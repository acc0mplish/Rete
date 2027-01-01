import { useCallback, useEffect, useRef, useState } from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi";
import "./approvalQueue.css";

const AUTO_REFRESH_MS = 15_000;
const MAX_AUTO_REFRESH_MS = 60_000;
const MAX_AUTO_FAILURES = 5;

type ActionKind = "approve" | "deny" | "revoke";
type Busy = { requestId: string; kind: ActionKind };
type Confirmation = { requestId: string; generation: number; kind: ActionKind };
type ClockBase = { serverNow: number; mono: number };
type VerificationState = "unknown" | "required" | "expired" | "fresh";
type Failure =
  | { scope: "load"; code: string; status: number }
  | { scope: "action"; action: ActionKind; code: string; status: number };

type Approval = {
  requestId: string;
  id: string;
  generation: number;
  mode: "desktop" | "terminal";
  client: "app" | "web";
  state: string;
  consent: string;
  approval: string;
  issuedAt: number;
  expiresAt: number;
  reason: string | null;
  requester: string | null;
  target: string | null;
  own: boolean;
  canRevoke: boolean;
};

type ApprovalSnapshot = {
  verified: boolean;
  expiresAt: number | null;
  now: number;
  items: Approval[];
  history: Approval[];
  enrollUrl: string | null;
  recoveryUrl: string | null;
  vaultUrl: string | null;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isApproval(value: unknown): value is Approval {
  if (!isRecord(value)) return false;
  const stringKeys = ["requestId", "id", "state", "consent", "approval"] as const;
  return stringKeys.every((key) => typeof value[key] === "string") &&
    (value.mode === "desktop" || value.mode === "terminal") &&
    (value.client === "app" || value.client === "web") &&
    typeof value.generation === "number" &&
    typeof value.issuedAt === "number" && Number.isFinite(value.issuedAt) &&
    typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt) &&
    isNullableString(value.reason) && isNullableString(value.requester) &&
    isNullableString(value.target) &&
    typeof value.own === "boolean" && typeof value.canRevoke === "boolean";
}

function isSnapshot(value: unknown): value is ApprovalSnapshot {
  if (!isRecord(value)) return false;
  return typeof value.verified === "boolean" &&
    (value.expiresAt === null ||
      (typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt))) &&
    typeof value.now === "number" && Number.isFinite(value.now) &&
    Array.isArray(value.items) && value.items.every(isApproval) &&
    Array.isArray(value.history) && value.history.every(isApproval) &&
    isNullableString(value.enrollUrl) && isNullableString(value.recoveryUrl) &&
    isNullableString(value.vaultUrl);
}

function monotonicNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function errorInfo(error: unknown): { code: string; status: number } {
  if (error instanceof ConsoleError) {
    return { code: error.code || "unknown", status: error.status };
  }
  if (isRecord(error)) {
    const code = typeof error.code === "string" && error.code
      ? error.code
      : error.name === "AbortError" ? "aborted" : "unknown";
    const status = typeof error.status === "number" ? error.status : 0;
    return { code, status };
  }
  return { code: "unknown", status: 0 };
}

function errorReason(failure: Failure, ko: boolean): string {
  const code = failure.code.toLowerCase();
  const status = failure.status;
  if (code === "aborted") {
    return ko ? "요청이 취소되었습니다. 새로고침하세요." : "Request was cancelled. Refresh first.";
  }
  if (code.includes("audit")) {
    return ko
      ? "감사 기록을 사용할 수 없어 거부되었습니다."
      : "Refused because audit recording was unavailable.";
  }
  if (code.includes("fresh") || code.includes("mfa") || code.includes("verif") ||
    code.includes("reverif") || code.includes("session") || status === 401) {
    return ko ? "새 관리자 인증이 필요합니다." : "Fresh admin verification required.";
  }
  if (code.includes("same") || code.includes("independent") || code.includes("self")) {
    return ko
      ? "본인 요청은 다른 관리자가 처리해야 합니다."
      : "Own request: another admin must act.";
  }
  if (code.includes("expire")) {
    return ko ? "요청이 만료되었습니다." : "The request expired.";
  }
  if (code.includes("pending") || code.includes("already") || code.includes("conflict") ||
    code.includes("stale")) {
    return ko
      ? "상태가 변경되었습니다. 새로고침하세요."
      : "State changed. Refresh first.";
  }
  if (code.includes("forbidden") || code.includes("permission") || status === 403) {
    return ko ? "이 작업을 수행할 권한이 없습니다." : "You are not permitted to do that.";
  }
  if (code.includes("not-found") || status === 404) {
    return ko ? "요청을 찾을 수 없습니다." : "The request was not found.";
  }
  if (status === 0 || code.includes("network")) {
    return ko ? "네트워크 오류가 발생했습니다." : "Network error.";
  }
  return ko ? "요청이 거부되었습니다." : "The request was refused.";
}

function trustedHttps(value: string | null | undefined): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  try {
    const base = typeof window !== "undefined" ? window.location.origin : undefined;
    const url = base ? new URL(value.trim(), base) : new URL(value.trim());
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
    return url.href;
  } catch {
    return null;
  }
}

function formatRemaining(ms: number, ko: boolean): string {
  if (!Number.isFinite(ms) || ms <= 0) return ko ? "만료됨" : "Expired";
  const totalSeconds = Math.ceil(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const clock = minutes > 0 ? `${minutes}:${String(seconds).padStart(2, "0")}` : `${seconds}s`;
  return ko ? `${clock} 남음` : `${clock} left`;
}

function formatTime(ms: number, ko: boolean): string {
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleTimeString(ko ? "ko-KR" : "en-US", {
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function formatDateTime(ms: number, ko: boolean): string {
  if (!Number.isFinite(ms)) return "—";
  try {
    return new Date(ms).toLocaleString(ko ? "ko-KR" : "en-US", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function modeLabel(mode: string, ko: boolean): string {
  if (mode === "desktop") return ko ? "데스크톱" : "Desktop";
  if (mode === "terminal") return ko ? "터미널" : "Terminal";
  return mode;
}

function clientLabel(client: string, ko: boolean): string {
  if (client === "app") return ko ? "앱" : "App";
  if (client === "web") return ko ? "웹" : "Web";
  return client;
}

function consentLabel(value: string, ko: boolean): string {
  switch (value.toLowerCase()) {
    case "granted": case "approved": case "yes": case "true":
      return ko ? "동의됨" : "Granted";
    case "denied": case "refused": case "no": case "false":
      return ko ? "거부됨" : "Denied";
    case "pending": case "required": case "awaiting":
      return ko ? "대기 중" : "Pending";
    default:
      return value || "—";
  }
}

function stateLabel(state: string, ko: boolean): string {
  switch (state.toLowerCase()) {
    case "pending": return ko ? "대기 중" : "Pending";
    case "approved": return ko ? "승인됨" : "Approved";
    case "denied": case "rejected": return ko ? "거부됨" : "Denied";
    case "revoked": return ko ? "철회됨" : "Revoked";
    case "expired": return ko ? "만료됨" : "Expired";
    case "cancelled": case "canceled": return ko ? "취소됨" : "Cancelled";
    case "consumed": return ko ? "사용됨" : "Consumed";
    default: return state;
  }
}

function actionLabel(kind: ActionKind, ko: boolean): string {
  if (kind === "approve") return ko ? "승인" : "Approve";
  if (kind === "deny") return ko ? "거부" : "Deny";
  return ko ? "철회" : "Revoke";
}

function confirmButtonLabel(kind: ActionKind, ko: boolean): string {
  if (kind === "approve") return ko ? "승인 확인" : "Confirm approve";
  if (kind === "deny") return ko ? "거부 확인" : "Confirm deny";
  return ko ? "철회 확인" : "Confirm revoke";
}

function confirmPrompt(kind: ActionKind, item: Approval, ko: boolean): string {
  const operator = item.requester ?? (ko ? "알 수 없음" : "Unknown");
  const device = item.target ?? "—";
  if (kind === "approve") {
    return ko
      ? `${operator} · ${device} 접근을 승인할까요?`
      : `Approve access for ${operator} on ${device}?`;
  }
  if (kind === "deny") {
    return ko
      ? `${operator} · ${device} 요청을 거부할까요?`
      : `Deny request from ${operator} on ${device}?`;
  }
  return ko
    ? `${operator} · ${device} 승인을 철회할까요?`
    : `Revoke approval for ${operator} on ${device}?`;
}

function verificationText(
  state: VerificationState,
  remaining: string | null,
  ko: boolean,
): string {
  if (state === "fresh") {
    if (!remaining) {
      return ko ? "관리자 인증이 확인되었습니다." : "Admin verification is fresh.";
    }
    return ko ? `인증 확인됨 · 만료까지 ${remaining}` : `Verified · ${remaining}`;
  }
  if (state === "expired") {
    return ko
      ? "인증이 만료되었습니다. 새 인증이 필요합니다."
      : "Verification expired. Fresh sign-in required.";
  }
  if (state === "required") {
    return ko ? "새 관리자 인증이 필요합니다." : "Fresh admin verification required.";
  }
  return ko ? "인증 상태를 불러오는 중입니다." : "Loading verification status…";
}

function isPending(item: Approval): boolean {
  return item.state.toLowerCase() === "pending";
}

function isEligible(
  item: Approval,
  snapshot: ApprovalSnapshot,
  now: number,
  kind: ActionKind,
): boolean {
  if (!snapshot.verified) return false;
  if (snapshot.expiresAt !== null && snapshot.expiresAt <= now) return false;
  if (!isPending(item) || item.expiresAt <= now) return false;
  if (item.own) return false;
  if (kind === "revoke" && !item.canRevoke) return false;
  return true;
}

function DetailFields({
  item,
  ko,
  timestamp,
}: {
  item: Approval;
  ko: boolean;
  timestamp: "time" | "datetime";
}) {
  const absolute = timestamp === "datetime"
    ? formatDateTime(item.expiresAt, ko)
    : formatTime(item.expiresAt, ko);
  return (
    <dl className="rp-approval__fields">
      <div className="rp-approval__field">
        <dt>{ko ? "기기" : "Device"}</dt>
        <dd>{item.target ?? "—"}</dd>
      </div>
      <div className="rp-approval__field">
        <dt>{ko ? "모드" : "Mode"}</dt>
        <dd>{modeLabel(item.mode, ko)} · {clientLabel(item.client, ko)}</dd>
      </div>
      <div className="rp-approval__field">
        <dt>{ko ? "동의" : "Consent"}</dt>
        <dd>{consentLabel(item.consent, ko)}</dd>
      </div>
      <div className="rp-approval__field">
        <dt>{ko ? "만료" : "Expires"}</dt>
        <dd>
          <time
            dateTime={new Date(item.expiresAt).toISOString()}
            title={formatDateTime(item.expiresAt, ko)}
          >
            {absolute}
          </time>
        </dd>
      </div>
      {item.reason && (
        <div className="rp-approval__field rp-approval__field--wide">
          <dt>{ko ? "사유" : "Reason"}</dt>
          <dd>{item.reason}</dd>
        </div>
      )}
    </dl>
  );
}

export function ApprovalQueue({ ko }: { ko: boolean }) {
  const api = useConsoleApi();
  const [snapshot, setSnapshot] = useState<ApprovalSnapshot | null>(null);
  const [clockBase, setClockBase] = useState<ClockBase | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [stale, setStale] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [autoPaused, setAutoPaused] = useState(false);
  const [autoNonce, setAutoNonce] = useState(0);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [, setTick] = useState(0);

  const mountedRef = useRef(true);
  const listAbortRef = useRef<AbortController | null>(null);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const listInFlightRef = useRef(false);
  const mutationInFlightRef = useRef(false);
  const autoFailuresRef = useRef(0);
  const snapshotRef = useRef<ApprovalSnapshot | null>(null);
  const clockBaseRef = useRef<ClockBase | null>(null);
  snapshotRef.current = snapshot;
  clockBaseRef.current = clockBase;

  const applySnapshot = useCallback((
    raw: ApprovalSnapshot,
    source: "manual" | "auto" | "action",
  ) => {
    setSnapshot(raw);
    setClockBase({ serverNow: raw.now, mono: monotonicNow() });
    setStale(false);
    setLoading(false);
    setRefreshing(false);
    autoFailuresRef.current = 0;
    setAutoPaused(false);
    if (source !== "auto") setAutoNonce((value) => value + 1);
    setFailure((previous) => (
      source === "action" || source === "manual"
        ? null
        : previous?.scope === "load" ? null : previous
    ));
  }, []);

  const load = useCallback(async (mode: "initial" | "manual" | "auto"): Promise<boolean> => {
    if (!mountedRef.current || listInFlightRef.current || mutationInFlightRef.current) {
      return false;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    listInFlightRef.current = true;
    if (mode !== "auto") {
      setRefreshing(true);
      setConfirm(null);
    }
    if (mode === "initial") setLoading(true);
    try {
      const result = await api<ApprovalSnapshot>("approval.list", {}, controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return false;
      if (!isSnapshot(result)) {
        setFailure({ scope: "load", code: "malformed-response", status: 502 });
        setStale(true);
        return false;
      }
      applySnapshot(result, mode === "auto" ? "auto" : "manual");
      return true;
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return false;
      setFailure({ scope: "load", ...errorInfo(error) });
      setStale(true);
      return false;
    } finally {
      if (listAbortRef.current === controller) {
        listAbortRef.current = null;
        listInFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    }
  }, [api, applySnapshot]);

  const executeAction = useCallback(async (
    kind: ActionKind,
    requestId: string,
  ): Promise<void> => {
    if (!mountedRef.current || mutationInFlightRef.current) return;
    if (listAbortRef.current) {
      listAbortRef.current.abort();
      listAbortRef.current = null;
      listInFlightRef.current = false;
      setRefreshing(false);
    }
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    mutationInFlightRef.current = true;
    setBusy({ requestId, kind });
    setConfirm(null);
    setFailure(null);
    let refreshAfter = false;
    try {
      const result = kind === "revoke"
        ? await api<unknown>("approval.revoke", { requestId }, controller.signal)
        : await api<unknown>(
          "approval.decide",
          { requestId, allow: kind === "approve" },
          controller.signal,
        );
      if (!mountedRef.current || controller.signal.aborted) return;
      if (isSnapshot(result)) {
        applySnapshot(result, "action");
      } else {
        setStale(true);
        refreshAfter = true;
      }
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return;
      setStale(true);
      setFailure({ scope: "action", action: kind, ...errorInfo(error) });
    } finally {
      if (mutationAbortRef.current === controller) {
        mutationAbortRef.current = null;
        mutationInFlightRef.current = false;
        if (mountedRef.current) {
          setBusy(null);
          if (refreshAfter) void load("manual");
        }
      }
    }
  }, [api, applySnapshot, load]);

  useEffect(() => {
    mountedRef.current = true;
    void load("initial");
    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      listInFlightRef.current = false;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      mutationInFlightRef.current = false;
    };
  }, [load]);

  const ticking = snapshot !== null && (
    snapshot.items.some(isPending) ||
    (snapshot.verified && snapshot.expiresAt !== null)
  );

  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => setTick((value) => (value + 1) % 1_000_000), 1000);
    return () => clearInterval(timer);
  }, [ticking]);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (cancelled) return;
      const failures = autoFailuresRef.current;
      if (failures >= MAX_AUTO_FAILURES) {
        setAutoPaused(true);
        return;
      }
      const delay = failures === 0
        ? AUTO_REFRESH_MS
        : Math.min(AUTO_REFRESH_MS * 2 ** failures, MAX_AUTO_REFRESH_MS);
      timer = setTimeout(() => {
        timer = null;
        if (cancelled) return;
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          schedule();
          return;
        }
        if (mutationInFlightRef.current || listInFlightRef.current) {
          schedule();
          return;
        }
        void load("auto").then((ok) => {
          if (cancelled) return;
          if (!ok && mutationInFlightRef.current) {
            schedule();
            return;
          }
          autoFailuresRef.current = ok ? 0 : autoFailuresRef.current + 1;
          if (autoFailuresRef.current >= MAX_AUTO_FAILURES) setAutoPaused(true);
          schedule();
        });
      }, delay);
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer !== null) clearTimeout(timer);
    };
  }, [load, autoNonce]);

  const now = snapshot && clockBase
    ? clockBase.serverNow + Math.max(0, monotonicNow() - clockBase.mono)
    : 0;
  const verificationValid = snapshot !== null && snapshot.verified &&
    (snapshot.expiresAt === null || snapshot.expiresAt > now);
  const verificationState: VerificationState = snapshot === null
    ? "unknown"
    : !snapshot.verified
      ? (snapshot.expiresAt !== null && snapshot.expiresAt <= now ? "expired" : "required")
      : snapshot.expiresAt !== null && snapshot.expiresAt <= now ? "expired" : "fresh";
  const verificationRemaining = snapshot !== null && snapshot.expiresAt !== null
    ? formatRemaining(snapshot.expiresAt - now, ko)
    : null;
  const locked = snapshot === null || clockBase === null || stale || refreshing ||
    loading || busy !== null;

  const confirmItem = confirm && snapshot
    ? snapshot.items.find((item) => (
      item.requestId === confirm.requestId && item.generation === confirm.generation
    )) ?? null
    : null;
  const confirmEligible = Boolean(
    confirm && snapshot && confirmItem && isEligible(confirmItem, snapshot, now, confirm.kind),
  );

  useEffect(() => {
    if (confirm && !confirmEligible) setConfirm(null);
  }, [confirm, confirmEligible]);

  const requestConfirm = (item: Approval, kind: ActionKind) => {
    if (locked) return;
    const base = clockBaseRef.current;
    const current = snapshotRef.current;
    if (!base || !current) return;
    const freshNow = base.serverNow + Math.max(0, monotonicNow() - base.mono);
    const target = current.items.find((entry) => (
      entry.requestId === item.requestId && entry.generation === item.generation
    ));
    if (!target || !isEligible(target, current, freshNow, kind)) return;
    setConfirm({ requestId: target.requestId, generation: target.generation, kind });
  };

  const submitConfirm = () => {
    if (!confirm || locked) return;
    const base = clockBaseRef.current;
    const current = snapshotRef.current;
    if (!base || !current) return;
    const freshNow = base.serverNow + Math.max(0, monotonicNow() - base.mono);
    const target = current.items.find((entry) => (
      entry.requestId === confirm.requestId && entry.generation === confirm.generation
    ));
    if (!target || !isEligible(target, current, freshNow, confirm.kind)) {
      setConfirm(null);
      return;
    }
    void executeAction(confirm.kind, target.requestId);
  };

  const goFresh = () => {
    setConfirm(null);
    if (typeof window !== "undefined") window.location.assign("/auth/fresh");
  };

  const blockedReason = (item: Approval, expired: boolean): string | null => {
    if (!isPending(item)) return null;
    if (expired) return ko ? "만료된 요청입니다." : "Request expired.";
    if (!verificationValid) {
      return ko ? "새 인증이 필요합니다." : "Fresh sign-in required.";
    }
    if (item.own) {
      return ko
        ? "본인 요청 — 다른 관리자가 처리해야 합니다."
        : "Own request — another admin must act.";
    }
    if (busy?.requestId === item.requestId) return ko ? "처리 중입니다." : "Processing…";
    if (stale) {
      return ko
        ? "최신 상태가 아닙니다. 새로고침하세요."
        : "Out of date — refresh first.";
    }
    if (refreshing) return ko ? "새로고침 중입니다." : "Refreshing…";
    if (busy) return ko ? "다른 작업을 처리 중입니다." : "Another action is in progress.";
    if (loading) return ko ? "불러오는 중입니다." : "Loading…";
    return null;
  };

  const renderPending = (current: ApprovalSnapshot) => {
    if (current.items.length === 0) {
      return (
        <p className="rp-approval__empty">
          {ko ? "대기 중인 승인이 없습니다." : "No pending approvals."}
        </p>
      );
    }
    return (
      <ul className="rp-approval__list">
        {current.items.map((item) => {
          const pending = isPending(item);
          const expired = item.expiresAt <= now;
          const effectiveState = pending && expired ? "expired" : item.state;
          const canApprove = !locked && isEligible(item, current, now, "approve");
          const canRevoke = !locked && isEligible(item, current, now, "revoke");
          const reason = pending ? blockedReason(item, expired) : null;
          const confirmation = confirm && confirm.requestId === item.requestId &&
            confirm.generation === item.generation ? confirm : null;
          const remaining = formatRemaining(item.expiresAt - now, ko);
          return (
            <li
              key={`${item.requestId}:${item.generation}`}
              className="rp-approval__row"
            >
              <div className="rp-approval__row-head">
                <div className="rp-approval__who">
                  <span className="rp-approval__who-label">{ko ? "요청자" : "Operator"}</span>
                  <strong className="rp-approval__operator">{item.requester ?? "—"}</strong>
                  {item.own && (
                    <span className="rp-approval__tag">{ko ? "본인" : "You"}</span>
                  )}
                </div>
                <div className="rp-approval__row-status">
                  <span
                    className="rp-approval__badge"
                    data-state={effectiveState.toLowerCase()}
                  >
                    {stateLabel(effectiveState, ko)}
                  </span>
                  {pending && (
                    <span
                      className={`rp-approval__countdown${expired ? " rp-approval__countdown--expired" : ""}`}
                      aria-label={ko ? `남은 시간 ${remaining}` : `Time remaining ${remaining}`}
                    >
                      {remaining}
                    </span>
                  )}
                </div>
              </div>
              <DetailFields item={item} ko={ko} timestamp={pending ? "time" : "datetime"} />
              {pending && (
                <div className="rp-approval__actions">
                  <button
                    type="button"
                    className="rp-approval__button rp-approval__button--primary"
                    onClick={() => requestConfirm(item, "approve")}
                    disabled={!canApprove}
                  >
                    {ko ? "승인" : "Approve"}
                  </button>
                  <button
                    type="button"
                    className="rp-approval__button"
                    onClick={() => requestConfirm(item, "deny")}
                    disabled={!canApprove}
                  >
                    {ko ? "거부" : "Deny"}
                  </button>
                  {item.canRevoke && (
                    <button
                      type="button"
                      className="rp-approval__button"
                      onClick={() => requestConfirm(item, "revoke")}
                      disabled={!canRevoke}
                    >
                      {ko ? "철회" : "Revoke"}
                    </button>
                  )}
                  {busy?.requestId === item.requestId && (
                    <span className="rp-approval__working" role="status">
                      {ko ? "처리 중…" : "Processing…"}
                    </span>
                  )}
                </div>
              )}
              {reason && <p className="rp-approval__reason">{reason}</p>}
              {confirmation && (
                <div
                  className="rp-approval__confirm"
                  role="group"
                  aria-label={confirmPrompt(confirmation.kind, item, ko)}
                >
                  <p className="rp-approval__confirm-text">
                    {confirmPrompt(confirmation.kind, item, ko)}
                  </p>
                  <div className="rp-approval__confirm-actions">
                    <button
                      type="button"
                      className="rp-approval__button rp-approval__button--primary"
                      onClick={submitConfirm}
                      disabled={locked || !confirmEligible}
                    >
                      {confirmButtonLabel(confirmation.kind, ko)}
                    </button>
                    <button
                      type="button"
                      className="rp-approval__button"
                      onClick={() => setConfirm(null)}
                      disabled={busy !== null}
                    >
                      {ko ? "취소" : "Cancel"}
                    </button>
                  </div>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    );
  };

  const enrollHref = trustedHttps(snapshot?.enrollUrl);
  const recoveryHref = trustedHttps(snapshot?.recoveryUrl);
  const vaultHref = trustedHttps(snapshot?.vaultUrl);
  const autoText = autoPaused
    ? (ko ? "자동 새로고침 일시 중지" : "Auto-refresh paused")
    : (ko ? `자동 새로고침 · ${AUTO_REFRESH_MS / 1000}초` : `Auto-refresh · ${AUTO_REFRESH_MS / 1000}s`);
  const failureTitle = failure
    ? failure.scope === "load"
      ? (ko ? "승인 목록을 불러오지 못했습니다" : "Could not load approvals")
      : (ko
        ? `${actionLabel(failure.action, ko)} 요청이 거부되었습니다`
        : `${actionLabel(failure.action, ko)} refused`)
    : "";
  const failureReason = failure ? errorReason(failure, ko) : "";

  return (
    <section className="rp-approval" aria-labelledby="rp-approval-title">
      <header className="rp-approval__head">
        <h1 id="rp-approval-title" className="rp-approval__title">
          {ko ? "OTP · 원격 승인" : "OTP · Remote approvals"}
        </h1>
        <span className="rp-approval__meta" aria-live="polite">{autoText}</span>
      </header>

      <div className="rp-approval__panels">
        <section className="rp-approval__panel" aria-labelledby="rp-approval-setup-title">
          <h2 id="rp-approval-setup-title" className="rp-approval__panel-title">
            {ko ? "관리자 설정" : "Admin setup"}
          </h2>
          <p className="rp-approval__status" data-state={verificationState}>
            {verificationText(verificationState, verificationRemaining, ko)}
          </p>
          <div className="rp-approval__links">
            {enrollHref ? (
              <a
                className="rp-approval__link"
                href={enrollHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {ko ? "등록 열기" : "Open enrollment"}
              </a>
            ) : (
              <span className="rp-approval__off">
                {ko ? "등록 비활성화" : "Enrollment disabled"}
              </span>
            )}
            {recoveryHref ? (
              <a
                className="rp-approval__link"
                href={recoveryHref}
                target="_blank"
                rel="noopener noreferrer"
              >
                {ko ? "복구 열기" : "Open recovery"}
              </a>
            ) : (
              <span className="rp-approval__off">
                {ko ? "복구 비활성화" : "Recovery disabled"}
              </span>
            )}
          </div>
          <p className="rp-approval__hint">
            {ko
              ? "등록·복구 링크는 신뢰된 HTTPS로 설정된 경우에만 표시됩니다."
              : "Enrollment and recovery links appear only when configured with trusted HTTPS."}
          </p>
          <button
            type="button"
            className="rp-approval__button rp-approval__button--primary"
            onClick={goFresh}
          >
            {verificationValid
              ? (ko ? "인증 새로고침" : "Refresh sign-in")
              : (ko ? "새 인증으로 로그인" : "Sign in again")}
          </button>
          <p className="rp-approval__hint">
            {ko
              ? "/auth/fresh로 이동합니다. 이전 승인 대상은 남지 않으며 자동 승인되지 않습니다."
              : "Goes to /auth/fresh. Any prior approval target is left behind; nothing is auto-approved."}
          </p>
        </section>

        <section className="rp-approval__panel" aria-labelledby="rp-approval-vault-title">
          <h2 id="rp-approval-vault-title" className="rp-approval__panel-title">
            {ko ? "개인 금고" : "Private vault"}
          </h2>
          <p className="rp-approval__hint">
            {ko ? "별도 제공자에서만 관리됩니다." : "Managed only by a separate provider."}
          </p>
          {vaultHref ? (
            <a
              className="rp-approval__link"
              href={vaultHref}
              target="_blank"
              rel="noopener noreferrer"
            >
              {ko ? "금고 제공자 열기" : "Open vault provider"}
            </a>
          ) : (
            <p className="rp-approval__off">
              {ko
                ? "금고 비활성화 — 제공자 링크가 설정되지 않았습니다."
                : "Vault disabled — no provider link configured."}
            </p>
          )}
        </section>
      </div>

      <section className="rp-approval__queue" aria-labelledby="rp-approval-queue-title">
        <div className="rp-approval__section-head">
          <h2 id="rp-approval-queue-title" className="rp-approval__section-title">
            {ko ? "승인 대기" : "Pending approvals"}
          </h2>
          <button
            type="button"
            className="rp-approval__button"
            onClick={() => void load("manual")}
            disabled={refreshing || loading || busy !== null}
          >
            {refreshing
              ? (ko ? "새로고침 중…" : "Refreshing…")
              : (ko ? "새로고침" : "Refresh")}
          </button>
        </div>
        {failure && (
          <div className="rp-approval__alert" role="alert">
            <div className="rp-approval__alert-body">
              <strong>{failureTitle}</strong>
              <span>
                {failureReason} <code className="rp-approval__code">{failure.code}</code>
              </span>
            </div>
            <button
              type="button"
              className="rp-approval__button"
              onClick={() => void load("manual")}
              disabled={refreshing || loading || busy !== null}
            >
              {failure.scope === "action"
                ? (ko ? "새로고침" : "Refresh")
                : (ko ? "다시 시도" : "Retry")}
            </button>
          </div>
        )}
        {loading && !snapshot && (
          <p className="rp-approval__empty">
            {ko ? "승인 목록을 불러오는 중…" : "Loading approvals…"}
          </p>
        )}
        {!snapshot && !loading && !failure && (
          <p className="rp-approval__empty">
            {ko ? "표시할 승인이 없습니다." : "Nothing to show."}
          </p>
        )}
        {snapshot && renderPending(snapshot)}
      </section>

      <section className="rp-approval__history" aria-labelledby="rp-approval-history-title">
        <div className="rp-approval__section-head">
          <h2 id="rp-approval-history-title" className="rp-approval__section-title">
            {ko ? "만료 및 처리 기록" : "Expired & handled history"}
          </h2>
        </div>
        {snapshot && snapshot.history.length > 0 ? (
          <ul className="rp-approval__list">
            {snapshot.history.map((item) => (
              <li
                key={`${item.requestId}:${item.generation}`}
                className="rp-approval__row rp-approval__row--history"
              >
                <div className="rp-approval__row-head">
                  <div className="rp-approval__who">
                    <span className="rp-approval__who-label">{ko ? "요청자" : "Operator"}</span>
                    <strong className="rp-approval__operator">{item.requester ?? "—"}</strong>
                    {item.own && (
                      <span className="rp-approval__tag">{ko ? "본인" : "You"}</span>
                    )}
                  </div>
                  <span
                    className="rp-approval__badge"
                    data-state={item.state.toLowerCase()}
                  >
                    {stateLabel(item.state, ko)}
                  </span>
                </div>
                <DetailFields item={item} ko={ko} timestamp="datetime" />
              </li>
            ))}
          </ul>
        ) : snapshot ? (
          <p className="rp-approval__empty">
            {ko ? "기록이 없습니다." : "No history yet."}
          </p>
        ) : null}
      </section>
    </section>
  );
}
