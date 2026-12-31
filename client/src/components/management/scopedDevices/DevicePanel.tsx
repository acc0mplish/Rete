import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  canViewScopedDevices, deviceSnapshotDeadline, type DeviceCommand, type DeviceSnapshot, type DeviceTransport,
  type ScopedDeviceRow,
} from "../../../../management/scopedDevices/model.ts";
import type { ManagementSession } from "../contracts.ts";
import type { ReportControls } from "../organizationReportControl/ReportControls.tsx";
import { useImeForm } from "../useImeForm.ts";
import { DeviceReportStatus, DeviceReportSummary } from "./DeviceReport.tsx";
import { useDeviceSnapshot } from "./useDeviceSnapshot.ts";
import "./devices.css";

const TransportContext = createContext<DeviceTransport | null>(null);
const ReportControlsContext = createContext<typeof ReportControls | null>(null);

export function DeviceProvider({ transport, reportControls, children }: {
  transport: DeviceTransport;
  reportControls?: typeof ReportControls;
  children: ReactNode;
}) {
  return <TransportContext.Provider value={transport}>
    <ReportControlsContext.Provider value={reportControls ?? null}>{children}</ReportControlsContext.Provider>
  </TransportContext.Provider>;
}

export function useDevicePanelEnabled(): boolean {
  return useContext(TransportContext) !== null;
}

const labels = {
  en: {
    title: "Scoped devices", search: "Search by device name or ID", submit: "Search", reload: "Reload",
    open: "Open details", detail: "Device details", export: "Preview export", preview: "Export preview",
    site: "Site", group: "Group", verified: "Access checked", synced: "Directory synced",
    empty: "No matching devices.", emptyPreview: "No devices to preview.",
    count: (count: number) => count === 1 ? "1 device" : `${count} devices`,
    loading: "Loading devices…", expired: "Device access information expired. Reload to continue.",
    invalid: "Could not verify the device response.", login: "Session expired. Sign in again.",
    denied: "Device access was denied.", missing: "Device is unavailable.",
    conflict: "Device scope changed. Reload to continue.", unavailable: "Could not load devices.",
  },
  ko: {
    title: "담당 기기", search: "기기 이름 또는 ID 검색", submit: "검색", reload: "다시 불러오기",
    open: "상세 보기", detail: "기기 상세", export: "내보내기 미리보기", preview: "내보내기 미리보기",
    site: "사업장", group: "그룹", verified: "접근 확인", synced: "등록부 동기화",
    empty: "조건에 맞는 기기가 없습니다.", emptyPreview: "미리 볼 기기가 없습니다.",
    count: (count: number) => `기기 ${count}대`,
    loading: "기기를 불러오는 중입니다.", expired: "기기 접근 정보가 만료되었습니다. 다시 불러오세요.",
    invalid: "기기 응답을 확인할 수 없습니다.", login: "세션이 만료되었습니다. 다시 로그인하세요.",
    denied: "기기 접근 권한이 없습니다.", missing: "기기를 볼 수 없습니다.",
    conflict: "기기 범위가 변경되었습니다. 다시 불러오세요.", unavailable: "기기를 불러올 수 없습니다.",
  },
} as const;

type Language = keyof typeof labels;

function DeviceList({ rows, language, action, open }: {
  rows: readonly ScopedDeviceRow[];
  language: Language;
  action: DeviceCommand["action"];
  open?: (id: string) => void;
}) {
  if (rows.length === 0) return null;
  const copy = labels[language];
  return <ul className="org-devices__list" role="list">
    {rows.map(({ id, name, siteId, groupId, report }) => <li key={id} className="org-devices__row"
      data-testid={open ? `scoped-row-${id}` : undefined}>
      <div className="org-devices__identity"><strong>{name}</strong><span>ID {id}</span></div>
      <div className="org-devices__scope"><span>{copy.site} {siteId}</span><span>{copy.group} {groupId}</span></div>
      {open && <button type="button" className="org-button" data-testid={`scoped-open-${id}`}
        aria-label={`${copy.open} · ${name} (${id})`} onClick={() => open(id)}>{copy.open}</button>}
      {action !== "export" && report && <DeviceReportStatus id={id} report={report} language={language} />}
    </li>)}
  </ul>;
}

function ConnectedPanel({ session, transport }: { session: ManagementSession; transport: DeviceTransport }) {
  const ReportControlsComponent = useContext(ReportControlsContext);
  const { result, search, open } = useDeviceSnapshot(transport, session);
  const heading = useId();
  const resultHeading = useId();
  const searchInput = useRef<HTMLInputElement>(null);
  const status = useRef<HTMLParagraphElement>(null);
  const resultTarget = useRef<HTMLHeadingElement>(null);
  const submittedQuery = useRef("");
  const currentDetail = useRef<DeviceSnapshot | null>(null);
  const reopenDevice = useRef<string | null>(null);
  const [conflictDevice, setConflictDevice] = useState<string | null>(null);
  const imeForm = useImeForm();
  const language = typeof document !== "undefined" &&
    /^ko(?:-|$)/i.test(document.documentElement.lang) ? "ko" : "en";
  const copy = labels[language];
  const ready = result.status === "ready" ? result : null;
  const snapshot = ready?.snapshot;
  const detail = ready?.action === "detail" ? snapshot : undefined;
  const device = detail?.rows[0];

  useLayoutEffect(() => {
    submittedQuery.current = "";
    setConflictDevice(null);
    if (searchInput.current) searchInput.current.value = "";
    return () => { reopenDevice.current = null; };
  }, [session, transport]);

  useLayoutEffect(() => {
    currentDetail.current = detail ?? null;
    return () => { currentDetail.current = null; };
  }, [detail]);

  useLayoutEffect(() => {
    const id = reopenDevice.current;
    if (!id || result.status === "loading") return;
    reopenDevice.current = null;
    if (result.status === "ready" && result.action === "list" &&
        result.snapshot.rows.some(row => row.id === id)) {
      open({ action: "detail", id });
    }
  }, [open, result]);

  useLayoutEffect(() => {
    if (ready && document.activeElement === status.current) resultTarget.current?.focus();
  }, [ready]);

  function openResult(command: Exclude<DeviceCommand, { action: "list" }>) {
    currentDetail.current = null;
    reopenDevice.current = null;
    setConflictDevice(null);
    status.current?.focus();
    open(command);
  }

  function searchDevices(query: string) {
    currentDetail.current = null;
    reopenDevice.current = null;
    setConflictDevice(null);
    search(query);
  }

  return <section className="org-devices" data-testid="scoped-devices" lang={language} aria-labelledby={heading}>
    <header className="org-devices__header">
      <h2 className="org-devices__title" id={heading}>{copy.title}</h2>
      <div className="org-devices__actions">
        <button type="button" className="org-button" data-testid="scoped-reload"
          onClick={() => searchDevices(submittedQuery.current)}>{copy.reload}</button>
        {snapshot?.canExport && <button type="button" className="org-button" data-testid="scoped-export"
          onClick={() => openResult({ action: "export" })}>{copy.export}</button>}
      </div>
    </header>
    <form {...imeForm} className="org-devices__search" role="search" aria-label={copy.search} onSubmit={event => {
      event.preventDefault();
      submittedQuery.current = searchInput.current?.value.trim() ?? "";
      searchDevices(submittedQuery.current);
    }}>
      <label className="org-devices__field">
        {copy.search}
        <input ref={searchInput} type="search" maxLength={200} autoComplete="off" data-testid="scoped-search" />
      </label>
      <button type="submit" className="org-button" data-testid="scoped-submit">{copy.submit}</button>
    </form>
    <p ref={status} tabIndex={-1} className="org-devices__status" data-testid="scoped-status"
      data-state={result.status} role="status" aria-live="polite" aria-atomic="true">
      {result.status === "ready" ? (result.snapshot.rows.length ? copy.count(result.snapshot.rows.length) :
        result.action === "export" ? copy.emptyPreview : copy.empty) : copy[result.status]}
    </p>
    {ready && <p className="org-devices__scope">
      <span>{copy.verified} <time dateTime={new Date(ready.snapshot.checkedAt).toISOString()}>
        {new Date(ready.snapshot.checkedAt).toLocaleString(language)}</time></span>
      <span>{copy.synced} <time dateTime={new Date(ready.snapshot.directorySyncedAt).toISOString()}>
        {new Date(ready.snapshot.directorySyncedAt).toLocaleString(language)}</time></span>
    </p>}
    {ready?.action === "list" && ready.snapshot.rows.length > 0 &&
      <DeviceReportSummary rows={ready.snapshot.rows} language={language} />}
    {ready?.action === "list" && <DeviceList rows={ready.snapshot.rows} language={language} action={ready.action}
      open={id => openResult({ action: "detail", id })} />}
    {ready && ready.action !== "list" && <section
      className={ready.action === "detail" ? "org-devices__detail" : "org-devices__preview"}
      data-testid={ready.action === "detail" ? "scoped-detail" : "scoped-preview"} aria-labelledby={resultHeading}>
      <h3 ref={resultTarget} id={resultHeading} tabIndex={-1}>{ready.action === "detail" ? copy.detail : copy.preview}</h3>
      <DeviceList rows={ready.snapshot.rows} language={language} action={ready.action} />
      {detail && device?.report && ReportControlsComponent && <ReportControlsComponent session={session} snapshot={detail} device={device}
        language={language} conflict={conflictDevice === device.id}
        isCurrent={() => currentDetail.current === detail && Date.now() < deviceSnapshotDeadline(detail)}
        onVerified={() => setConflictDevice(null)}
        onRefresh={reason => {
          currentDetail.current = null;
          setConflictDevice(reason === "conflict" ? device.id : null);
          reopenDevice.current = device.id;
          status.current?.focus();
          // The detail opener only accepts IDs from a current list snapshot.
          search(device.id);
        }} />}
    </section>}
  </section>;
}

export function DevicePanel({ session }: { session: ManagementSession }) {
  const transport = useContext(TransportContext);
  return transport && canViewScopedDevices(session) ? <ConnectedPanel session={session} transport={transport} /> : null;
}
