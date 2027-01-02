import { useLayoutEffect, useRef, useState } from "react";
import { IconChevron, IconClose, IconInfo, IconRefresh, IconWarn } from "../../Icons.tsx";
import { ReportReview } from "../organizationReportControl/ReportReview.tsx";
import type { DeviceRecord, DeviceRow, Inventory, LiveInventoryRequest, ManagementSession } from "../contracts.ts";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import { DeviceActions } from "./DeviceActions.tsx";
import {
  DeviceDiagnostics,
  HistoryList,
  INITIAL_POLICY_DRAFT,
  PermissionControls,
  RiskCard,
  parseTelemetry,
  type DiagnosticsError,
  type HistorySelection,
  type PermissionKey,
  type PermissionNotice,
  type PermissionPending,
  type Telemetry,
} from "./DeviceDiagnostics.tsx";
import "./inspector.css";

type LoadError = { kind: "http"; status: number } | { kind: "network" } | { kind: "stale" };
type Tab = "overview" | "history";

const statusText = (state: DeviceRow["reportState"], suspended: boolean | undefined, ko: boolean, outage: boolean) => {
  if (outage) return ko ? "수집 장애" : "Collection outage";
  if (suspended) return ko ? "보고 중지" : "Suspended";
  const labels: Record<DeviceRow["reportState"], [string, string]> = {
    normal: ["Normal", "정상"], delayed: ["Delayed", "지연"], "long-unreported": ["Long unreported", "장기 미보고"],
    "never-reported": ["Never reported", "보고 없음"], pending: ["Pending", "대기 중"],
  };
  return ko ? labels[state][1] : labels[state][0];
};

const UNREPORTED_VERSION = "미보고";
const versionLabel = (version: DeviceRow["version"], lastReportAt: string | null | undefined, ko: boolean): DeviceRow["version"] =>
  !ko && lastReportAt === null && version === UNREPORTED_VERSION ? "Not reported" : version;

const osLabel = (value: unknown, ko: boolean) => {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "windows" || raw === "win" || raw === "win32" || raw.startsWith("windows ")) return "Windows";
  if (raw === "macos" || raw === "mac" || raw === "darwin" || raw === "osx" || raw === "mac os" || raw.startsWith("macos ")) return "macOS";
  if (raw === "linux" || raw.startsWith("linux ")) return "Linux";
  return ko ? "OS 미확인" : "Unknown";
};

const hasCollectionOutage = (value: unknown): boolean => {
  if (value === true) return true;
  if (!value) return false;
  if (typeof value === "string") {
    const state = value.trim().toLowerCase();
    return state !== "" && !["none", "resolved", "inactive", "cleared", "ended", "false"].includes(state);
  }
  if (typeof value === "object") {
    const outage = value as Record<string, unknown>;
    if (typeof outage.active === "boolean") return outage.active;
    if (typeof outage.resolved === "boolean") return !outage.resolved;
    return true;
  }
  return false;
};

const telemetryStatus = (caught: unknown): number | null => {
  if (caught instanceof ConsoleError) return Number.isFinite(caught.status) ? caught.status : null;
  if (typeof caught === "object" && caught !== null && "status" in caught) {
    const status = (caught as { status?: unknown }).status;
    if (typeof status === "number" && Number.isFinite(status)) return status;
  }
  return null;
};

const classifyTelemetryError = (caught: unknown): DiagnosticsError => {
  const status = telemetryStatus(caught);
  if (status === null) return { kind: "network" };
  if (status === 404 || status === 405 || status === 501) return { kind: "unsupported" };
  if (status === 403) return { kind: "forbidden" };
  if (status === 401) return { kind: "unauthorized" };
  if (status === 409) return { kind: "conflict" };
  return { kind: "http", status };
};

const isAccessLost = (caught: unknown): boolean => {
  const status = telemetryStatus(caught);
  if (status === 401 || status === 403) return true;
  if (status !== 409) return false;
  const code = caught instanceof ConsoleError
    ? caught.code
    : typeof caught === "object" && caught !== null && "code" in caught
      ? (caught as { code?: unknown }).code
      : undefined;
  return typeof code === "string" && /^stale[-_]?(session|scope)$/i.test(code);
};

export function Inspector({ session, inventory, ko, onRefresh, admin, row, onClose, onChanged }: {
  session: ManagementSession; inventory: Inventory<LiveInventoryRequest>; ko: boolean; onRefresh: () => void; admin: boolean;
  row: DeviceRow; onClose: () => void; onChanged: (conflict?: boolean) => void;
}) {
  const l = (en: string, kor: string) => (ko ? kor : en);
  const api = useConsoleApi();
  const [record, setRecord] = useState<DeviceRecord | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [revoked, setRevoked] = useState(false);
  const [denied, setDenied] = useState(false);
  const [nonce, setNonce] = useState(0);
  const seq = useRef(0);
  const blockedRow = useRef<string | null>(null);
  const onRefreshRef = useRef(onRefresh);

  const [telemetry, setTelemetry] = useState<Telemetry | null>(null);
  const [telemetryLoading, setTelemetryLoading] = useState(true);
  const [telemetryError, setTelemetryError] = useState<DiagnosticsError | null>(null);
  const [telemetryNonce, setTelemetryNonce] = useState(0);
  const telemetrySeq = useRef(0);
  const [permissionSaving, setPermissionSaving] = useState(false);
  const [permissionPending, setPermissionPending] = useState<PermissionPending | null>(null);
  const [permissionNotice, setPermissionNotice] = useState<PermissionNotice | null>(null);
  const permSeq = useRef(0);
  const permAbort = useRef<AbortController | null>(null);
  const scopeKey = `${row.id}|${session.organization.id}|${session.principal.id}|${session.scopeRevision}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const [historySelection, setHistorySelection] = useState<HistorySelection | null>(null);

  useLayoutEffect(() => {
    onRefreshRef.current = onRefresh;
  });

  useLayoutEffect(() => {
    setHistorySelection(null);
  }, [scopeKey]);

  useLayoutEffect(() => {
    if (blockedRow.current === row.id) return;
    blockedRow.current = null;
    const controller = new AbortController();
    const current = ++seq.current;
    setLoading(true); setError(null); setRevoked(false); setDenied(false); setRecord(null);
    const scopeRevision = session.scopeRevision;
    inventory.getDevice(row.id, { scopeRevision, signal: controller.signal }).then((res) => {
      if (controller.signal.aborted || current !== seq.current) return;
      if (!res.ok) {
        setRecord(null); setLoading(false); setHistorySelection(null);
        const status = res.error.status;
        if (status === 401) {
          blockedRow.current = row.id;
          setRevoked(true);
          onRefreshRef.current();
        } else if (status === 403) {
          blockedRow.current = row.id;
          setDenied(true);
          onRefreshRef.current();
        } else {
          setError({ kind: "http", status });
        }
        return;
      }
      if (res.data.scopeRevision !== scopeRevision || res.data.device.id !== row.id) {
        blockedRow.current = row.id;
        setRecord(null); setError({ kind: "stale" }); setLoading(false); setHistorySelection(null);
        onRefreshRef.current();
        return;
      }
      setRecord(res.data.device); setLoading(false);
    }).catch(() => {
      if (controller.signal.aborted || current !== seq.current) return;
      setRecord(null); setHistorySelection(null);
      setError({ kind: "network" }); setLoading(false);
    });
    return () => { controller.abort(); };
  }, [inventory, row.id, session.scopeRevision, nonce]);

  useLayoutEffect(() => {
    setPermissionPending(null);
    setPermissionNotice(null);
    setPermissionSaving(false);
    return () => {
      permAbort.current?.abort();
      permAbort.current = null;
      permSeq.current += 1;
    };
  }, [row.id, session.organization.id, session.principal.id, session.scopeRevision]);

  useLayoutEffect(() => {
    const controller = new AbortController();
    const current = ++telemetrySeq.current;
    const requestedScope = scopeKey;
    setTelemetry(null);
    setTelemetryLoading(true);
    setTelemetryError(null);
    setPermissionPending(null);
    (async () => {
      try {
        const raw = await api<unknown>("telemetry.read", { id: row.id }, controller.signal);
        if (controller.signal.aborted || current !== telemetrySeq.current || scopeKeyRef.current !== requestedScope) return;
        const parsed = parseTelemetry(raw, row.id);
        if (!parsed) {
          setTelemetry(null);
          setTelemetryError({ kind: "invalid" });
          setTelemetryLoading(false);
          return;
        }
        setTelemetry(parsed);
        setTelemetryLoading(false);
      } catch (caught: unknown) {
        if (controller.signal.aborted || current !== telemetrySeq.current || scopeKeyRef.current !== requestedScope) return;
        if (isAccessLost(caught)) setHistorySelection(null);
        setTelemetry(null);
        setTelemetryError(classifyTelemetryError(caught));
        setTelemetryLoading(false);
      }
    })();
    return () => { controller.abort(); };
  }, [api, row.id, session.organization.id, session.principal.id, session.scopeRevision, telemetryNonce, scopeKey]);

  const reloadTelemetry = () => { setTelemetryNonce((value) => value + 1); };
  const reload = () => {
    blockedRow.current = null;
    permAbort.current?.abort();
    permAbort.current = null;
    permSeq.current += 1;
    setPermissionSaving(false);
    setPermissionPending(null);
    setPermissionNotice(null);
    setNonce((value) => value + 1);
    setTelemetryNonce((value) => value + 1);
  };

  const applyPermission = async (key: PermissionKey, next: boolean) => {
    const currentTelemetry = telemetry;
    if (!currentTelemetry || currentTelemetry.stale || permissionSaving || !admin) return;
    const generation = currentTelemetry.generation;
    if (generation === null) return;
    const permissions = currentTelemetry.permissions;
    let version: number;
    let fullPermissions: Record<string, boolean>;
    if (permissions === null) {
      if (typeof INITIAL_POLICY_DRAFT[key] !== "boolean") return;
      version = 0;
      fullPermissions = { ...INITIAL_POLICY_DRAFT, [key]: next };
    } else {
      if (typeof permissions[key] !== "boolean") return;
      if (currentTelemetry.version === null) return;
      version = currentTelemetry.version;
      fullPermissions = { ...permissions, [key]: next };
    }
    const controller = new AbortController();
    permAbort.current?.abort();
    permAbort.current = controller;
    const current = ++permSeq.current;
    const requestedScope = scopeKeyRef.current;
    setPermissionSaving(true);
    setPermissionNotice(null);
    try {
      const raw = await api<unknown>("telemetry.permissions", {
        id: row.id,
        generation,
        version,
        permissions: fullPermissions,
      }, controller.signal);
      if (controller.signal.aborted || current !== permSeq.current || scopeKeyRef.current !== requestedScope) return;
      const parsed = parseTelemetry(raw, row.id);
      if (!parsed) {
        setPermissionPending(null);
        setPermissionNotice({ kind: "invalid" });
        setTelemetryNonce((value) => value + 1);
        return;
      }
      setTelemetry(parsed);
      setPermissionPending(null);
    } catch (caught: unknown) {
      if (controller.signal.aborted || current !== permSeq.current || scopeKeyRef.current !== requestedScope) return;
      const status = telemetryStatus(caught);
      if (isAccessLost(caught)) {
        telemetrySeq.current += 1;
        setTelemetry(null);
        setTelemetryLoading(false);
        setTelemetryError(classifyTelemetryError(caught));
        setHistorySelection(null);
        setPermissionPending(null);
        setPermissionSaving(false);
        setPermissionNotice(status === 401 ? { kind: "unauthorized" } : status === 403 ? { kind: "forbidden" } : { kind: "conflict" });
      } else if (status === 409) {
        setPermissionPending(null);
        setPermissionNotice({ kind: "conflict" });
        setTelemetryNonce((value) => value + 1);
      } else if (status === 404 || status === 405 || status === 501) {
        setPermissionPending(null);
        setPermissionNotice({ kind: "unsupported" });
      } else {
        setPermissionNotice({ kind: "error", status });
      }
    } finally {
      if (permAbort.current === controller) permAbort.current = null;
      if (current === permSeq.current) setPermissionSaving(false);
    }
  };

  const requestPermission = (key: PermissionKey, next: boolean) => {
    if (permissionSaving) return;
    setPermissionNotice(null);
    setPermissionPending({ key, next });
  };

  const display = record ?? row;
  const outage = hasCollectionOutage(record?.collectionOutage);
  const statusKey = outage ? "outage" : display.reportSuspended ? "suspended" : display.reportState;
  const errorText = (err: LoadError) => err.kind === "stale"
    ? l("The session scope changed, so details were cleared. Recheck to reload.", "세션 범위가 변경되어 상세 정보를 지웠습니다. 다시 확인해 주세요.")
    : err.kind === "network"
      ? l("Could not reach the server. Check the connection and recheck.", "서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.")
      : err.status === 404
        ? l("Device not found in this scope.", "이 범위에서 기기를 찾을 수 없습니다.")
        : l(`Request failed (${err.status}).`, `요청에 실패했습니다 (${err.status}).`);

  if (denied) {
    return (
      <aside className="rc-inspector" aria-label={l("Device inspector", "기기 상세")}>
        <div className="rc-body">
          <div className="rc-state rc-danger" role="alert">
            <IconWarn size={20} />
            <strong>{l("Access denied", "접근이 거부되었습니다")}</strong>
            <p>{l("You no longer have permission to view this device. Close this panel or ask an administrator for access.", "이 기기를 볼 권한이 없습니다. 패널을 닫거나 관리자에게 권한을 요청하세요.")}</p>
            <button className="rc-dismiss" type="button" onClick={onClose}><IconClose size={15} /> {l("Close", "닫기")}</button>
          </div>
        </div>
      </aside>
    );
  }

  return (
    <aside className="rc-inspector" aria-label={l("Device inspector", "기기 상세")}>
      <header className="rc-head">
        <div className="rc-title-row">
          <h2 className="rc-title">{display.name}</h2>
          <button className="rc-close" type="button" onClick={onClose} aria-label={l("Close", "닫기")}><IconClose size={18} /></button>
        </div>
        <div className="rc-sub">{osLabel(display.os, ko)} · {display.group?.label ?? l("Ungrouped", "그룹 없음")}</div>
        <div className="rc-badges">
          <span className={`rc-badge rc-${statusKey}`}>{statusText(display.reportState, display.reportSuspended, ko, outage)}</span>
          <span className="rc-version">{versionLabel(display.version, display.lastReportAt, ko)}</span>
        </div>
      </header>
      <div className="rc-tabs-row">
        <div className="rc-tabs" role="tablist">
          <button className="rc-tab" type="button" role="tab" aria-selected={tab === "overview"} onClick={() => setTab("overview")}>{l("Overview", "개요")}</button>
          <button className="rc-tab" type="button" role="tab" aria-selected={tab === "history"} onClick={() => setTab("history")}>{l("Change history", "변경 이력")}</button>
        </div>
        <div className="rc-inspector-actions">
          <button className="rc-refresh" type="button" onClick={reload} disabled={loading} aria-label={l("Recheck", "다시 확인")} title={l("Reloads device details from the server", "서버에서 기기 상세를 다시 불러옵니다")}>
            <IconRefresh size={15} /><span className="rc-sr-only">{l("Recheck", "다시 확인")}</span>
          </button>
          <a className="rc-link" href={`#/manage/clients/${encodeURIComponent(display.id)}`} aria-label={l("Full details", "전체 상세")} title={l("Full details", "전체 상세")}>
            <IconChevron size={14} /><span className="rc-sr-only">{l("Full details", "전체 상세")}</span>
          </a>
        </div>
      </div>
      <div className="rc-body" role="tabpanel">
        {loading && <div className="rc-state" role="status"><IconRefresh size={18} />{l("Loading device details…", "기기 상세 불러오는 중…")}</div>}
        {!loading && revoked && <div className="rc-state rc-danger" role="alert"><IconWarn size={20} /><strong>{l("Access revoked", "접근 권한이 해제되었습니다")}</strong><p>{l("Your session can no longer read this device. Recheck or ask an administrator.", "세션에서 이 기기를 더 이상 읽을 수 없습니다. 다시 확인하거나 관리자에게 문의하세요.")}</p></div>}
        {!loading && error && <div className="rc-state rc-danger" role="alert"><IconWarn size={20} /><strong>{l("Could not load details", "상세 정보를 불러오지 못했습니다")}</strong><p>{errorText(error)}</p></div>}
        {!loading && record && tab === "overview" && (
          <>
            <RiskCard device={display} record={record} telemetry={telemetry} loading={telemetryLoading} error={telemetryError} outage={outage} ko={ko} />
            <DeviceDiagnostics device={display} telemetry={telemetry} loading={telemetryLoading} error={telemetryError} ko={ko} onRetry={reloadTelemetry} showWarnings={false} />
            <DeviceActions session={session} row={row} ko={ko} admin={admin} />
            <PermissionControls
              telemetry={telemetry}
              loading={telemetryLoading}
              error={telemetryError}
              ko={ko}
              admin={admin}
              saving={permissionSaving}
              pending={permissionPending}
              notice={permissionNotice}
              onRequest={requestPermission}
              onConfirm={() => { if (permissionPending) void applyPermission(permissionPending.key, permissionPending.next); }}
              onCancel={() => { if (!permissionSaving) setPermissionPending(null); }}
            />
            <section className="rc-section rc-detail">
              <h3>{l("Device details", "기기 정보")}</h3>
              <dl className="rc-grid">
                <dt>{l("Profile", "프로필")}</dt><dd>{record.profile.kind === "observed" ? record.profile.value : l("Unavailable", "확인 불가")}</dd>
                <dt>{l("Site", "사이트")}</dt><dd>{display.site.label}</dd>
                <dt>{l("Owner", "소유자")}</dt><dd>{record.owner ?? l("Unassigned", "미할당")}</dd>
                <dt>{l("Organization", "조직")}</dt><dd>{session.organization.label}</dd>
              </dl>
            </section>
            {record.lastError.kind !== "observed" && (
              <div className="rc-note"><IconInfo size={15} /><p>{record.lastError.kind === "missing" ? l("Last error information is unavailable.", "마지막 오류 정보를 확인할 수 없습니다.") : l("No last error reported.", "보고된 마지막 오류가 없습니다.")}</p></div>
            )}
            <section className="rc-section">
              <h3>{l("Capabilities", "지원 기능")}</h3>
              {record.capabilities.length === 0 ? <p className="rc-muted">{l("No capability information.", "기능 정보가 없습니다.")}</p> : (
                <ul className="rc-caps">{record.capabilities.map((c) => {
                  const label = c.available.kind === "observed" ? (c.available.value ? l("Available", "사용 가능") : l("Unavailable", "사용 불가")) : l("Unknown", "확인 불가");
                  const tone = c.available.kind === "observed" ? (c.available.value ? "rc-cap-ok" : "rc-cap-no") : "rc-cap-unknown";
                  return <li key={c.id}><span>{c.label}</span><span className={tone}>{label}</span></li>;
                })}</ul>
              )}
            </section>
            {admin && record.reportControl && (
              <section className="rc-review"><ReportReview control={record.reportControl} organizationId={session.organization.id} scopeRevision={session.scopeRevision} deviceName={record.name} ko={ko} onChanged={() => onChanged(false)} onConflict={() => onChanged(true)} onEnded={onRefresh} /></section>
            )}
          </>
        )}
        {!loading && record && tab === "history" && (
          <HistoryList
            record={record}
            telemetry={telemetry}
            telemetryLoading={telemetryLoading}
            telemetryError={telemetryError}
            ko={ko}
            scopeKey={scopeKey}
            selection={historySelection}
            onSelectionChange={setHistorySelection}
          />
        )}
        {!loading && !revoked && !error && !record && <div className="rc-state">{l("No details available.", "표시할 상세 정보가 없습니다.")}</div>}
      </div>
    </aside>
  );
}
