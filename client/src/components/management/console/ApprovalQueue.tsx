import { useCallback, useEffect, useRef, useState } from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi";
import "./approvalQueue.css";

const AUTO_REFRESH_MS = 15_000;
const MAX_AUTO_REFRESH_MS = 60_000;
const MAX_AUTO_FAILURES = 5;
const PENDING_PAGE_SIZE = 100;
const HISTORY_PAGE_SIZE = 100;
const MAX_APPROVAL_ID_LENGTH = 128;
const APPROVAL_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const STALE_CURSOR_STATUS = 409;
const STALE_CURSOR_CODE = "stale-approval-cursor";
const STALE_SCOPE_CODE = "stale-scope";
const STALE_SESSION_CODE = "stale-session";
const DISPLAYABLE_ERROR_CODES: ReadonlySet<string> = new Set<string>([
  "aborted",
  "already-approved",
  "already-decided",
  "already-denied",
  "approval-already-decided",
  "approval-conflict",
  "approval-expired",
  "approval-not-found",
  "approval-not-pending",
  "audit-unavailable",
  "conflict",
  "forbidden",
  "fresh-auth-required",
  "fresh-verification-required",
  "independent-approver-required",
  "invalid-request",
  "malformed-response",
  "mfa-required",
  "network-error",
  "not-found",
  "not-pending",
  "own-approval",
  "permission-denied",
  "rate-limited",
  "reverification-required",
  "same-admin",
  "same-operator",
  "self-approval",
  "stale-approval-cursor",
  "stale-scope",
  "stale-session",
  "timeout",
  "unauthorized",
  "unavailable",
  "unknown",
  "verification-required",
]);

type ActionKind = "approve" | "deny" | "revoke";
type Busy = { requestId: string; kind: ActionKind };
type Confirmation = {
  requestId: string;
  generation: number;
  kind: ActionKind;
  fingerprint: string;
  freshness: string;
};
type ClockBase = { serverNow: number; mono: number };
type VerificationState = "unknown" | "required" | "expired" | "fresh";
type Failure =
  | { scope: "load"; code: string; status: number }
  | {
      scope: "action";
      action: ActionKind;
      code: string;
      status: number;
      outcome: "denied" | "unconfirmed";
      requestId: string;
      generation: number;
    };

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
  canDecide: boolean;
  canReject: boolean;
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
  nextAfter?: string | null;
  nextHistoryAfter?: string | null;
};

type PageState = {
  cursor: string | null;
  stack: (string | null)[];
  nextAfter: string | null;
  historyAfter: string | null;
  historyStack: (string | null)[];
  nextHistoryAfter: string | null;
};

type PagerKind = "pending" | "history";
type PagerDirection = "previous" | "next";
type PagingFocusIntent = {
  pager: PagerKind;
  direction: PagerDirection;
  phase: "loading" | "failed";
  viaRetry: boolean;
  target: PageState;
};

function sameCursorTrail(
  a: (string | null)[],
  b: (string | null)[],
): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function emptyPage(): PageState {
  return {
    cursor: null,
    stack: [],
    nextAfter: null,
    historyAfter: null,
    historyStack: [],
    nextHistoryAfter: null,
  };
}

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
    typeof value.own === "boolean" &&
    typeof value.canDecide === "boolean" &&
    typeof value.canReject === "boolean" &&
    typeof value.canRevoke === "boolean";
}

function isSnapshot(value: unknown): value is ApprovalSnapshot {
  if (!isRecord(value)) return false;
  const nextAfter = value.nextAfter;
  const nextHistoryAfter = value.nextHistoryAfter;
  return typeof value.verified === "boolean" &&
    (value.expiresAt === null ||
      (typeof value.expiresAt === "number" && Number.isFinite(value.expiresAt))) &&
    typeof value.now === "number" && Number.isFinite(value.now) &&
    Array.isArray(value.items) && value.items.every(isApproval) &&
    Array.isArray(value.history) && value.history.every(isApproval) &&
    isNullableString(value.enrollUrl) && isNullableString(value.recoveryUrl) &&
    isNullableString(value.vaultUrl) &&
    (nextAfter === undefined || nextAfter === null || typeof nextAfter === "string") &&
    (nextHistoryAfter === undefined || nextHistoryAfter === null ||
      typeof nextHistoryAfter === "string");
}

function isValidApprovalId(value: string): boolean {
  return value.length > 0 && value.length <= MAX_APPROVAL_ID_LENGTH &&
    APPROVAL_ID_PATTERN.test(value);
}

type PagingValidation =
  | { ok: true; nextAfter: string | null }
  | { ok: false };

function validatePaging(
  snapshot: ApprovalSnapshot,
  currentCursor: string | null,
  stack: (string | null)[],
): PagingValidation {
  const items = snapshot.items;
  if (items.length > PENDING_PAGE_SIZE) return { ok: false };
  const requestIds = new Set<string>();
  for (const item of items) {
    if (requestIds.has(item.requestId)) return { ok: false };
    requestIds.add(item.requestId);
  }
  const raw = snapshot.nextAfter;
  if (raw === undefined || raw === null) return { ok: true, nextAfter: null };
  if (typeof raw !== "string" || !isValidApprovalId(raw)) return { ok: false };
  if (items.length !== PENDING_PAGE_SIZE) return { ok: false };
  const last = items[items.length - 1];
  if (!last || last.requestId !== raw) return { ok: false };
  if (raw === currentCursor || stack.includes(raw)) return { ok: false };
  return { ok: true, nextAfter: raw };
}

type HistoryPagingValidation =
  | { ok: true; nextHistoryAfter: string | null }
  | { ok: false };

function isActiveHistoryEntry(item: Approval): boolean {
  const approval = item.approval.toLowerCase();
  const state = item.state.toLowerCase();
  return approval === "approved" && (state === "approved" || state === "pending");
}

function validateHistoryPaging(
  snapshot: ApprovalSnapshot,
  currentCursor: string | null,
  stack: (string | null)[],
): HistoryPagingValidation {
  const raw = snapshot.nextHistoryAfter;
  if (raw !== undefined && raw !== null &&
    (typeof raw !== "string" || !isValidApprovalId(raw))) {
    return { ok: false };
  }
  const paged = (raw !== undefined && raw !== null) || currentCursor !== null;
  const history = snapshot.history;
  if (paged) {
    const requestIds = new Set<string>();
    for (const entry of history) {
      if (!isValidApprovalId(entry.requestId) || requestIds.has(entry.requestId)) {
        return { ok: false };
      }
      requestIds.add(entry.requestId);
    }
  }
  let activeCount = 0;
  let lastActiveRequestId: string | null = null;
  for (const entry of history) {
    if (isActiveHistoryEntry(entry)) {
      activeCount += 1;
      lastActiveRequestId = entry.requestId;
    }
  }
  if (raw === undefined || raw === null) return { ok: true, nextHistoryAfter: null };
  if (activeCount !== HISTORY_PAGE_SIZE) return { ok: false };
  if (lastActiveRequestId === null || lastActiveRequestId !== raw) return { ok: false };
  if (raw === currentCursor || stack.includes(raw)) return { ok: false };
  return { ok: true, nextHistoryAfter: raw };
}

function approvalFingerprint(item: Approval): string {
  return JSON.stringify([
    item.requestId,
    item.id,
    item.generation,
    item.mode,
    item.client,
    item.state,
    item.consent,
    item.approval,
    item.issuedAt,
    item.expiresAt,
    item.reason,
    item.requester,
    item.target,
    item.own,
    item.canDecide,
    item.canReject,
    item.canRevoke,
  ]);
}

function snapshotFreshness(snapshot: ApprovalSnapshot): string {
  return `${snapshot.verified ? "1" : "0"}:${snapshot.expiresAt ?? "none"}`;
}

function findApproval(
  snapshot: ApprovalSnapshot,
  requestId: string,
  generation: number,
): Approval | null {
  return snapshot.items.find((item) => (
    item.requestId === requestId && item.generation === generation
  )) ?? snapshot.history.find((item) => (
    item.requestId === requestId && item.generation === generation
  )) ?? null;
}

function isStaleAccessFailure(info: { code: string; status: number }): boolean {
  const code = info.code.toLowerCase();
  return code === STALE_SCOPE_CODE || code === STALE_SESSION_CODE;
}

function isUnauthorized(info: { code: string; status: number }): boolean {
  const code = info.code.toLowerCase();
  return isStaleAccessFailure(info) || info.status === 401 || info.status === 403 ||
    code.includes("unauthorized") || code.includes("forbidden") ||
    code.includes("permission") || code.includes("session") ||
    code.includes("fresh") || code.includes("mfa") ||
    code.includes("verif") || code.includes("reverif");
}

function notifyApprovalChanged(): void {
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new Event("rete:approval-changed"));
  }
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

function isAmbiguousFailure(info: { code: string; status: number }): boolean {
  const code = info.code.toLowerCase();
  if (code === "aborted" || code.includes("network") || code.includes("timeout") ||
    code.includes("malformed") || code.includes("unavailable")) {
    return true;
  }
  if (info.status === 0 || info.status === 408 || info.status >= 500) return true;
  return info.status < 400;
}

function isStaleCursorFailure(info: { code: string; status: number }): boolean {
  return info.status === STALE_CURSOR_STATUS && info.code === STALE_CURSOR_CODE;
}

function isActionConfirmed(item: Approval, action: ActionKind): boolean {
  const state = item.state.toLowerCase();
  const approval = item.approval.toLowerCase();
  if (action === "approve") {
    return approval === "approved" || state === "approved";
  }
  if (action === "deny") {
    return approval === "denied" || approval === "rejected" ||
      approval === "refused" || state === "denied" || state === "rejected" ||
      state === "refused";
  }
  return approval === "revoked" || state === "revoked";
}

function isActionReconciled(failure: Failure, snapshot: ApprovalSnapshot): boolean {
  if (failure.scope !== "action" || failure.outcome !== "unconfirmed") return false;
  const item = findApproval(snapshot, failure.requestId, failure.generation);
  if (!item) return false;
  return isActionConfirmed(item, failure.action);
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
    code.includes("reverif") || code.includes("session") ||
    code.includes(STALE_SCOPE_CODE) || status === 401) {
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
    case "allowed": case "granted": case "approved": case "yes": case "true":
      return ko ? "허용됨" : "Allowed";
    case "denied": case "refused": case "rejected": case "no": case "false":
      return ko ? "거부됨" : "Denied";
    case "revoked":
      return ko ? "철회됨" : "Revoked";
    case "released":
      return ko ? "해제됨" : "Released";
    case "pending": case "required": case "awaiting":
      return ko ? "대기 중" : "Pending";
    default:
      return ko ? "알 수 없음" : (value || "—");
  }
}

function approvalLabel(value: string, ko: boolean): string {
  switch (value.toLowerCase()) {
    case "pending":
      return ko ? "승인 대기" : "Pending approval";
    case "approved":
      return ko ? "승인됨" : "Approved";
    case "rejected": case "denied":
      return ko ? "거부됨" : "Rejected";
    case "revoked":
      return ko ? "철회됨" : "Revoked";
    case "released":
      return ko ? "해제됨" : "Released";
    default:
      return ko ? "알 수 없음" : (value || "—");
  }
}

function stateLabel(state: string, ko: boolean): string {
  switch (state.toLowerCase()) {
    case "pending": return ko ? "대기 중" : "Pending";
    case "approved": return ko ? "승인됨" : "Approved";
    case "denied": case "rejected": return ko ? "거부됨" : "Denied";
    case "revoked": return ko ? "철회됨" : "Revoked";
    case "released": return ko ? "해제됨" : "Released";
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

function isRevokeApplicable(item: Approval): boolean {
  if (item.approval.toLowerCase() !== "approved") return false;
  const state = item.state.toLowerCase();
  return state === "pending" || state === "approved";
}

function isEligible(
  item: Approval,
  snapshot: ApprovalSnapshot,
  now: number,
  kind: ActionKind,
): boolean {
  if (!snapshot.verified) return false;
  if (snapshot.expiresAt !== null && snapshot.expiresAt <= now) return false;
  if (item.own) return false;
  if (kind === "revoke") {
    return item.canRevoke && isRevokeApplicable(item) && item.expiresAt > now;
  }
  if (!isPending(item) || item.expiresAt <= now) return false;
  if (kind === "approve") return item.canDecide;
  return item.canReject;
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
        <dt>{ko ? "호스트 동의" : "Host consent"}</dt>
        <dd>{consentLabel(item.consent, ko)}</dd>
      </div>
      <div className="rp-approval__field">
        <dt>{ko ? "관리자 승인" : "Admin approval"}</dt>
        <dd>{approvalLabel(item.approval, ko)}</dd>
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
  const [listing, setListing] = useState(false);
  const [page, setPage] = useState<PageState>(emptyPage);
  const [, setTick] = useState(0);

  const mountedRef = useRef(true);
  const listAbortRef = useRef<AbortController | null>(null);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const listInFlightRef = useRef(false);
  const mutationInFlightRef = useRef(false);
  const confirmButtonRef = useRef<HTMLButtonElement | null>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const pendingPreviousRef = useRef<HTMLButtonElement | null>(null);
  const pendingNextRef = useRef<HTMLButtonElement | null>(null);
  const historyPreviousRef = useRef<HTMLButtonElement | null>(null);
  const historyNextRef = useRef<HTMLButtonElement | null>(null);
  const retryButtonRef = useRef<HTMLButtonElement | null>(null);
  const pendingHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const historyHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const pagingFocusRef = useRef<PagingFocusIntent | null>(null);
  // Boolean-only recovery marker so a purge after a manual read can restore
  // focus without retaining any snapshot, cursor, or page target.
  const focusRecoveryRef = useRef(false);
  const accessLostRef = useRef(false);
  const autoFailuresRef = useRef(0);
  const snapshotRef = useRef<ApprovalSnapshot | null>(null);
  const clockBaseRef = useRef<ClockBase | null>(null);
  const pageRef = useRef<PageState>(emptyPage());
  snapshotRef.current = snapshot;
  clockBaseRef.current = clockBase;

  const commitPage = useCallback((next: PageState) => {
    pageRef.current = next;
    setPage(next);
  }, []);

  const purge = useCallback(() => {
    pagingFocusRef.current = null;
    snapshotRef.current = null;
    clockBaseRef.current = null;
    setSnapshot(null);
    setClockBase(null);
    setConfirm(null);
    commitPage(emptyPage());
  }, [commitPage]);

  const applySnapshot = useCallback((
    raw: ApprovalSnapshot,
    source: "manual" | "auto" | "action",
    baseMono: number,
    nextPage: PageState,
  ) => {
    commitPage(nextPage);
    setSnapshot(raw);
    setClockBase({ serverNow: raw.now, mono: baseMono });
    setStale(false);
    setLoading(false);
    setRefreshing(false);
    accessLostRef.current = false;
    focusRecoveryRef.current = false;
    autoFailuresRef.current = 0;
    setAutoPaused(false);
    setConfirm((previous) => {
      if (!previous) return previous;
      const target = findApproval(raw, previous.requestId, previous.generation);
      if (!target ||
        approvalFingerprint(target) !== previous.fingerprint ||
        snapshotFreshness(raw) !== previous.freshness ||
        !isEligible(target, raw, raw.now, previous.kind)) {
        return null;
      }
      return previous;
    });
    if (source !== "auto") setAutoNonce((value) => value + 1);
    setFailure((previous) => {
      if (!previous) return previous;
      if (previous.scope === "load") return null;
      if (source === "action") return null;
      return isActionReconciled(previous, raw) ? null : previous;
    });
    notifyApprovalChanged();
  }, [commitPage]);

  const load = useCallback(async (
    mode: "initial" | "manual" | "auto",
    targetPage?: PageState,
  ): Promise<boolean> => {
    if (!mountedRef.current || listInFlightRef.current || mutationInFlightRef.current) {
      return false;
    }
    if (mode === "auto" &&
      (pagingFocusRef.current !== null || accessLostRef.current)) {
      return true;
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    listInFlightRef.current = true;
    setListing(true);
    if (mode !== "auto") {
      setRefreshing(true);
      setConfirm(null);
    }
    if (mode === "initial") {
      setLoading(true);
      commitPage(emptyPage());
    }
    const committedPage = mode === "initial" ? emptyPage() : pageRef.current;
    const basePage = mode === "initial" ? null : targetPage ?? pageRef.current;
    let requestedAfter: string | null = basePage ? basePage.cursor : null;
    let trail: (string | null)[] = basePage ? basePage.stack : [];
    let requestedHistoryAfter: string | null = basePage ? basePage.historyAfter : null;
    let historyTrail: (string | null)[] = basePage ? basePage.historyStack : [];
    let retriedCommitted = false;
    let fellBackToFirst = false;
    const rejectMalformed = () => {
      setFailure({ scope: "load", code: "malformed-response", status: 502 });
      setStale(true);
      setConfirm(null);
      if (snapshotRef.current === null) {
        if (mode === "manual") focusRecoveryRef.current = true;
        purge();
      }
    };
    try {
      for (;;) {
        // Record the exact cursor pair and both trails of this attempt before
        // calling out, so a retry replaces a stale target with what actually
        // failed. Continuation cursors are cleared: they belong to the old page.
        const pendingIntent = pagingFocusRef.current;
        if (pendingIntent !== null) {
          pagingFocusRef.current = {
            ...pendingIntent,
            target: {
              cursor: requestedAfter,
              stack: [...trail],
              nextAfter: null,
              historyAfter: requestedHistoryAfter,
              historyStack: [...historyTrail],
              nextHistoryAfter: null,
            },
          };
        }
        const requestStart = monotonicNow();
        const params = requestedAfter !== null
          ? (requestedHistoryAfter !== null
            ? { after: requestedAfter, historyAfter: requestedHistoryAfter }
            : { after: requestedAfter })
          : (requestedHistoryAfter !== null
            ? { historyAfter: requestedHistoryAfter }
            : {});
        let result: unknown;
        try {
          result = await api<ApprovalSnapshot>("approval.list", params, controller.signal);
        } catch (error) {
          if (!mountedRef.current || controller.signal.aborted) return false;
          const info = errorInfo(error);
          if (isStaleCursorFailure(info)) {
            const matchesCommitted =
              requestedAfter === committedPage.cursor &&
              requestedHistoryAfter === committedPage.historyAfter &&
              sameCursorTrail(trail, committedPage.stack) &&
              sameCursorTrail(historyTrail, committedPage.historyStack);
            const isFirstPage =
              requestedAfter === null && requestedHistoryAfter === null &&
              trail.length === 0 && historyTrail.length === 0;
            if (!retriedCommitted && !matchesCommitted) {
              retriedCommitted = true;
              requestedAfter = committedPage.cursor;
              trail = [...committedPage.stack];
              requestedHistoryAfter = committedPage.historyAfter;
              historyTrail = [...committedPage.historyStack];
              continue;
            }
            if (!fellBackToFirst && !isFirstPage) {
              fellBackToFirst = true;
              requestedAfter = null;
              trail = [];
              requestedHistoryAfter = null;
              historyTrail = [];
              continue;
            }
          }
          throw error;
        }
        if (!mountedRef.current || controller.signal.aborted) return false;
        if (!isSnapshot(result)) {
          rejectMalformed();
          return false;
        }
        const paging = validatePaging(result, requestedAfter, trail);
        if (!paging.ok) {
          rejectMalformed();
          return false;
        }
        const historyPaging = validateHistoryPaging(result, requestedHistoryAfter, historyTrail);
        if (!historyPaging.ok) {
          rejectMalformed();
          return false;
        }
        let restart = false;
        if (requestedAfter !== null && result.items.length === 0) {
          requestedAfter = null;
          trail = [];
          restart = true;
        }
        if (requestedHistoryAfter !== null && result.history.length === 0) {
          requestedHistoryAfter = null;
          historyTrail = [];
          restart = true;
        }
        if (restart) continue;
        applySnapshot(
          result,
          mode === "auto" ? "auto" : "manual",
          requestStart,
          {
            cursor: requestedAfter,
            stack: trail,
            nextAfter: paging.nextAfter,
            historyAfter: requestedHistoryAfter,
            historyStack: historyTrail,
            nextHistoryAfter: historyPaging.nextHistoryAfter,
          },
        );
        return true;
      }
    } catch (error) {
      if (!mountedRef.current || controller.signal.aborted) return false;
      const info = errorInfo(error);
      setFailure({ scope: "load", ...info });
      setStale(true);
      setConfirm(null);
      if (isUnauthorized(info)) {
        accessLostRef.current = true;
        if (mode === "manual") focusRecoveryRef.current = true;
        purge();
      } else if (snapshotRef.current === null) {
        if (mode === "manual") focusRecoveryRef.current = true;
        purge();
      }
      return false;
    } finally {
      if (listAbortRef.current === controller) {
        listAbortRef.current = null;
        listInFlightRef.current = false;
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
          setListing(false);
        }
      }
    }
  }, [api, applySnapshot, commitPage, purge]);

  const executeAction = useCallback(async (
    kind: ActionKind,
    requestId: string,
    generation: number,
  ): Promise<void> => {
    if (!mountedRef.current || mutationInFlightRef.current) return;
    pagingFocusRef.current = null;
    focusRecoveryRef.current = false;
    if (listAbortRef.current) {
      listAbortRef.current.abort();
      listAbortRef.current = null;
      listInFlightRef.current = false;
      setRefreshing(false);
      setListing(false);
    }
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    mutationInFlightRef.current = true;
    setBusy({ requestId, kind });
    setConfirm(null);
    setFailure(null);
    let refreshAfter = false;
    const requestStart = monotonicNow();
    try {
      const result = kind === "revoke"
        ? await api<unknown>("approval.revoke", { requestId }, controller.signal)
        : await api<unknown>(
          "approval.decide",
          { requestId, allow: kind === "approve" },
          controller.signal,
        );
      if (!mountedRef.current || mutationAbortRef.current !== controller ||
        controller.signal.aborted) {
        return;
      }
      let actionSnapshot: ApprovalSnapshot | null = null;
      let actionPage: PageState | null = null;
      if (isSnapshot(result)) {
        const paging = validatePaging(result, null, []);
        const historyPaging = validateHistoryPaging(result, null, []);
        if (paging.ok && historyPaging.ok) {
          actionSnapshot = result;
          actionPage = {
            cursor: null,
            stack: [],
            nextAfter: paging.nextAfter,
            historyAfter: null,
            historyStack: [],
            nextHistoryAfter: historyPaging.nextHistoryAfter,
          };
        }
      }
      if (actionSnapshot !== null && actionPage !== null) {
        applySnapshot(actionSnapshot, "action", requestStart, actionPage);
      } else {
        setFailure({
          scope: "action",
          action: kind,
          code: "malformed-response",
          status: 502,
          outcome: "unconfirmed",
          requestId,
          generation,
        });
        notifyApprovalChanged();
        commitPage(emptyPage());
        setStale(true);
        setConfirm(null);
        refreshAfter = true;
      }
    } catch (error) {
      if (!mountedRef.current || mutationAbortRef.current !== controller ||
        controller.signal.aborted) {
        return;
      }
      const info = errorInfo(error);
      const ambiguous = isAmbiguousFailure(info);
      setStale(true);
      setConfirm(null);
      setFailure({
        scope: "action",
        action: kind,
        ...info,
        outcome: ambiguous ? "unconfirmed" : "denied",
        requestId,
        generation,
      });
      // A 401/403 action denial always loses access, even when the error code
      // text (for example "unavailable") would otherwise look ambiguous.
      if (isStaleAccessFailure(info) || info.status === 401 || info.status === 403 ||
        (!ambiguous && isUnauthorized(info))) {
        accessLostRef.current = true;
        purge();
      }
    } finally {
      const current = mutationAbortRef.current === controller;
      if (current) {
        mutationAbortRef.current = null;
        mutationInFlightRef.current = false;
      }
      if (current && mountedRef.current && !controller.signal.aborted) {
        setBusy(null);
        if (refreshAfter) void load("manual");
      }
    }
  }, [api, applySnapshot, commitPage, load, purge]);

  useEffect(() => {
    mountedRef.current = true;
    pagingFocusRef.current = null;
    focusRecoveryRef.current = false;
    accessLostRef.current = false;
    setBusy(null);
    setFailure(null);
    setRefreshing(false);
    void load("initial");
    return () => {
      mountedRef.current = false;
      pagingFocusRef.current = null;
      focusRecoveryRef.current = false;
      listAbortRef.current?.abort();
      listAbortRef.current = null;
      listInFlightRef.current = false;
      mutationAbortRef.current?.abort();
      mutationAbortRef.current = null;
      mutationInFlightRef.current = false;
    };
  }, [load]);

  const ticking = snapshot !== null && (
    snapshot.items.some((item) => isPending(item) || isRevokeApplicable(item)) ||
    snapshot.history.some((item) => isPending(item) || isRevokeApplicable(item)) ||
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
        if (pagingFocusRef.current !== null || accessLostRef.current) {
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
  const pagerLocked = locked || listing;
  const canPrevious = page.stack.length > 0;
  const canNext = page.nextAfter !== null;
  const showPager = snapshot !== null && snapshot.items.length > 0 &&
    (canPrevious || canNext);
  const canPreviousHistory = page.historyStack.length > 0;
  const canNextHistory = page.nextHistoryAfter !== null;
  const showHistoryPager = snapshot !== null && (canPreviousHistory || canNextHistory);

  const confirmItem: Approval | null = confirm && snapshot
    ? findApproval(snapshot, confirm.requestId, confirm.generation)
    : null;
  const confirmEligible = Boolean(
    confirm && snapshot && confirmItem && !locked &&
    approvalFingerprint(confirmItem) === confirm.fingerprint &&
    snapshotFreshness(snapshot) === confirm.freshness &&
    isEligible(confirmItem, snapshot, now, confirm.kind),
  );

  useEffect(() => {
    if (confirm && !confirmEligible) setConfirm(null);
  }, [confirm, confirmEligible]);

  useEffect(() => {
    if (confirm && confirmButtonRef.current) {
      confirmButtonRef.current.focus();
    }
  }, [confirm]);

  useEffect(() => {
    const intent = pagingFocusRef.current;
    if (!intent || intent.phase !== "loading") return;
    if (refreshing || listing || loading || listInFlightRef.current) return;
    const invoked = intent.pager === "pending"
      ? (intent.direction === "previous"
        ? pendingPreviousRef.current
        : pendingNextRef.current)
      : (intent.direction === "previous"
        ? historyPreviousRef.current
        : historyNextRef.current);
    const sibling = intent.pager === "pending"
      ? (intent.direction === "previous"
        ? pendingNextRef.current
        : pendingPreviousRef.current)
      : (intent.direction === "previous"
        ? historyNextRef.current
        : historyPreviousRef.current);
    const heading = intent.pager === "pending"
      ? pendingHeadingRef.current
      : historyHeadingRef.current;
    const failed = failure !== null && failure.scope === "load";
    if (failed) {
      pagingFocusRef.current = { ...intent, phase: "failed" };
    } else {
      pagingFocusRef.current = null;
    }
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    const focusLost = active === null || active === document.body ||
      active === document.documentElement || active === invoked ||
      (intent.viaRetry && active === retryButtonRef.current);
    if (!focusLost) return;
    const focusCandidate = (target: HTMLElement | null): boolean => {
      if (!target || !target.isConnected ||
        (target as HTMLButtonElement).disabled === true ||
        typeof target.focus !== "function") {
        return false;
      }
      target.focus();
      return document.activeElement === target;
    };
    if (focusCandidate(invoked)) return;
    if (focusCandidate(sibling)) return;
    if (failed && focusCandidate(retryButtonRef.current)) return;
    void focusCandidate(heading);
  }, [refreshing, listing, loading, failure, snapshot]);

  useEffect(() => {
    if (!focusRecoveryRef.current) return;
    if (refreshing || listing || loading || listInFlightRef.current) return;
    if (failure === null || failure.scope !== "load") return;
    if (typeof document === "undefined") return;
    const active = document.activeElement;
    const focusLost = active === null || active === document.body ||
      active === document.documentElement;
    if (!focusLost) {
      focusRecoveryRef.current = false;
      return;
    }
    const retry = retryButtonRef.current;
    if (!retry || !retry.isConnected || retry.disabled === true ||
      typeof retry.focus !== "function") {
      return;
    }
    focusRecoveryRef.current = false;
    retry.focus();
  }, [refreshing, listing, loading, failure, snapshot]);

  const cancelConfirm = () => {
    setConfirm(null);
    const trigger = triggerRef.current;
    if (trigger && typeof trigger.focus === "function") {
      trigger.focus();
    }
  };

  const requestConfirm = (
    item: Approval,
    kind: ActionKind,
    trigger: HTMLElement | null,
  ) => {
    if (locked) return;
    const base = clockBaseRef.current;
    const current = snapshotRef.current;
    if (!base || !current) return;
    const freshNow = base.serverNow + Math.max(0, monotonicNow() - base.mono);
    const target = findApproval(current, item.requestId, item.generation);
    if (!target || !isEligible(target, current, freshNow, kind)) return;
    triggerRef.current = trigger;
    setConfirm({
      requestId: target.requestId,
      generation: target.generation,
      kind,
      fingerprint: approvalFingerprint(target),
      freshness: snapshotFreshness(current),
    });
  };

  const submitConfirm = () => {
    if (!confirm || locked) return;
    const base = clockBaseRef.current;
    const current = snapshotRef.current;
    if (!base || !current) return;
    const freshNow = base.serverNow + Math.max(0, monotonicNow() - base.mono);
    const target = findApproval(current, confirm.requestId, confirm.generation);
    if (!target ||
      approvalFingerprint(target) !== confirm.fingerprint ||
      snapshotFreshness(current) !== confirm.freshness ||
      !isEligible(target, current, freshNow, confirm.kind)) {
      setConfirm(null);
      return;
    }
    void executeAction(confirm.kind, target.requestId, target.generation);
  };

  const goFresh = () => {
    setConfirm(null);
    if (typeof window !== "undefined") window.location.assign("/auth/fresh?returnTo=approval");
  };

  const refreshManual = () => {
    if (!mountedRef.current || listInFlightRef.current || mutationInFlightRef.current) return;
    pagingFocusRef.current = null;
    focusRecoveryRef.current = false;
    void load("manual");
  };

  const retryManualLoad = () => {
    if (!mountedRef.current || refreshing || loading || listing || busy !== null ||
      listInFlightRef.current || mutationInFlightRef.current) {
      return;
    }
    focusRecoveryRef.current = false;
    const previous = pagingFocusRef.current;
    if (failure?.scope === "load" && previous?.phase === "failed") {
      pagingFocusRef.current = { ...previous, phase: "loading", viaRetry: true };
      void load("manual", previous.target);
    } else {
      pagingFocusRef.current = null;
      void load("manual");
    }
  };

  const goToPage = (direction: "previous" | "next") => {
    if (locked || listing || listInFlightRef.current || mutationInFlightRef.current) return;
    const current = pageRef.current;
    let target: PageState;
    if (direction === "previous") {
      if (current.stack.length === 0) return;
      const cursor = current.stack[current.stack.length - 1] ?? null;
      target = { ...current, cursor, stack: current.stack.slice(0, -1), nextAfter: null };
    } else {
      const cursor = current.nextAfter;
      if (cursor === null || cursor === current.cursor || current.stack.includes(cursor)) {
        return;
      }
      target = { ...current, cursor, stack: [...current.stack, current.cursor], nextAfter: null };
    }
    pagingFocusRef.current = {
      pager: "pending",
      direction,
      phase: "loading",
      viaRetry: false,
      target,
    };
    triggerRef.current = null;
    setConfirm(null);
    void load("manual", target);
  };

  const goToHistoryPage = (direction: "previous" | "next") => {
    if (locked || listing || listInFlightRef.current || mutationInFlightRef.current) return;
    const current = pageRef.current;
    let target: PageState;
    if (direction === "previous") {
      if (current.historyStack.length === 0) return;
      const historyAfter = current.historyStack[current.historyStack.length - 1] ?? null;
      target = {
        ...current,
        historyAfter,
        historyStack: current.historyStack.slice(0, -1),
        nextHistoryAfter: null,
      };
    } else {
      const cursor = current.nextHistoryAfter;
      if (cursor === null || cursor === current.historyAfter ||
        current.historyStack.includes(cursor)) {
        return;
      }
      target = {
        ...current,
        historyAfter: cursor,
        historyStack: [...current.historyStack, current.historyAfter],
        nextHistoryAfter: null,
      };
    }
    pagingFocusRef.current = {
      pager: "history",
      direction,
      phase: "loading",
      viaRetry: false,
      target,
    };
    triggerRef.current = null;
    setConfirm(null);
    void load("manual", target);
  };

  const blockedReason = (
    item: Approval,
    kind: "approve" | "deny" | "revoke",
    expired: boolean,
  ): string | null => {
    if (kind === "revoke") {
      if (!isRevokeApplicable(item) || !item.canRevoke) return null;
      if (expired) return ko ? "만료된 요청입니다." : "Request expired.";
    } else if (kind === "approve") {
      if (!isPending(item) || !item.canDecide) return null;
      if (expired) return ko ? "만료된 요청입니다." : "Request expired.";
    } else {
      if (!isPending(item) || !item.canReject) return null;
      if (expired) return ko ? "만료된 요청입니다." : "Request expired.";
    }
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

  const renderConfirmation = (item: Approval, confirmation: Confirmation) => (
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
          ref={confirmButtonRef}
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
          onClick={cancelConfirm}
          disabled={busy !== null}
        >
          {ko ? "취소" : "Cancel"}
        </button>
      </div>
    </div>
  );

  const confirmationFor = (
    item: Approval,
    current: ApprovalSnapshot,
  ): Confirmation | null => {
    if (!confirm ||
      confirm.requestId !== item.requestId ||
      confirm.generation !== item.generation ||
      approvalFingerprint(item) !== confirm.fingerprint ||
      snapshotFreshness(current) !== confirm.freshness ||
      !isEligible(item, current, now, confirm.kind)) {
      return null;
    }
    return confirm;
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
          const revocable = isRevokeApplicable(item);
          const active = pending || revocable;
          const expired = item.expiresAt <= now;
          const effectiveState = active && expired ? "expired" : item.state;
          const showApprove = pending && item.canDecide === true;
          const showDeny = pending && item.canReject === true;
          const showDecide = showApprove || showDeny;
          const canApproveNow = !locked && isEligible(item, current, now, "approve");
          const canDenyNow = !locked && isEligible(item, current, now, "deny");
          const showRevoke = item.canRevoke === true && revocable;
          const canRevokeNow = !locked && isEligible(item, current, now, "revoke");
          const approveReason = showApprove
            ? blockedReason(item, "approve", expired)
            : null;
          const denyReason = showDeny ? blockedReason(item, "deny", expired) : null;
          const decideReason = approveReason ?? denyReason;
          const revokeReason = showRevoke ? blockedReason(item, "revoke", expired) : null;
          const reason = decideReason ?? revokeReason;
          const confirmation = confirmationFor(item, current);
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
                  {active && (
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
              {(showDecide || showRevoke) && (
                <div className="rp-approval__actions">
                  {showApprove && (
                    <button
                      type="button"
                      className="rp-approval__button rp-approval__button--primary"
                      onClick={(event) => (
                        requestConfirm(item, "approve", event.currentTarget)
                      )}
                      disabled={!canApproveNow}
                    >
                      {ko ? "승인" : "Approve"}
                    </button>
                  )}
                  {showDeny && (
                    <button
                      type="button"
                      className="rp-approval__button"
                      onClick={(event) => (
                        requestConfirm(item, "deny", event.currentTarget)
                      )}
                      disabled={!canDenyNow}
                    >
                      {ko ? "거부" : "Deny"}
                    </button>
                  )}
                  {showRevoke && (
                    <button
                      type="button"
                      className="rp-approval__button"
                      onClick={(event) => (
                        requestConfirm(item, "revoke", event.currentTarget)
                      )}
                      disabled={!canRevokeNow}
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
              {confirmation && renderConfirmation(item, confirmation)}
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
      : failure.outcome === "unconfirmed"
        ? (ko
          ? `${actionLabel(failure.action, ko)} 결과가 확인되지 않았습니다`
          : `${actionLabel(failure.action, ko)} outcome not confirmed`)
        : (ko
          ? `${actionLabel(failure.action, ko)} 요청이 거부되었습니다`
          : `${actionLabel(failure.action, ko)} refused`)
    : "";
  const failureReason = failure
    ? failure.scope === "action" && failure.outcome === "unconfirmed"
      ? (ko
        ? "응답을 받지 못해 결과가 확인되지 않았습니다. 새로고침으로 상태를 확인하세요."
        : "No response was received, so the outcome is not confirmed. Refresh to check the status.")
      : errorReason(failure, ko)
    : "";
  const displayedCode = failure && DISPLAYABLE_ERROR_CODES.has(failure.code)
    ? failure.code
    : null;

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
            {ko ? "다시 로그인" : "Sign in again"}
          </button>
          <p className="rp-approval__hint">
            {ko
              ? "다시 로그인해도 요청은 자동 승인되지 않습니다."
              : "Signing in again does not auto-approve requests."}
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
          <h2
            id="rp-approval-queue-title"
            ref={pendingHeadingRef}
            tabIndex={-1}
            className="rp-approval__section-title"
          >
            {ko ? "승인 대기" : "Pending approvals"}
          </h2>
          <button
            type="button"
            className="rp-approval__button"
            onClick={refreshManual}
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
                {failureReason}
                {displayedCode !== null && (
                  <> <code className="rp-approval__code">{displayedCode}</code></>
                )}
              </span>
            </div>
            <button
              ref={retryButtonRef}
              type="button"
              className="rp-approval__button"
              onClick={retryManualLoad}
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
        {showPager && (
          <nav
            className="rp-approval__pager"
            aria-label={ko ? "승인 대기 페이지" : "Pending approval pages"}
          >
            <button
              ref={pendingPreviousRef}
              type="button"
              className="rp-approval__button"
              onClick={() => goToPage("previous")}
              disabled={pagerLocked || !canPrevious}
              aria-label={ko ? "이전 페이지" : "Previous page"}
            >
              {ko ? "이전" : "Previous"}
            </button>
            <button
              ref={pendingNextRef}
              type="button"
              className="rp-approval__button"
              onClick={() => goToPage("next")}
              disabled={pagerLocked || !canNext}
              aria-label={ko ? "다음 페이지" : "Next page"}
            >
              {ko ? "다음" : "Next"}
            </button>
          </nav>
        )}
      </section>

      <section className="rp-approval__history" aria-labelledby="rp-approval-history-title">
        <div className="rp-approval__section-head">
          <h2
            id="rp-approval-history-title"
            ref={historyHeadingRef}
            tabIndex={-1}
            className="rp-approval__section-title"
          >
            {ko ? "만료 및 처리 기록" : "Expired & handled history"}
          </h2>
        </div>
        {snapshot && snapshot.history.length > 0 ? (
          <ul className="rp-approval__list">
            {snapshot.history.map((item) => {
              const revocable = isRevokeApplicable(item);
              const active = isPending(item) || revocable;
              const expired = active && item.expiresAt <= now;
              const effectiveState = expired ? "expired" : item.state;
              const remaining = formatRemaining(item.expiresAt - now, ko);
              const showRevoke = item.canRevoke === true && revocable;
              const canRevokeNow = !locked && isEligible(item, snapshot, now, "revoke");
              const revokeReason = showRevoke
                ? blockedReason(item, "revoke", item.expiresAt <= now)
                : null;
              const confirmation = confirmationFor(item, snapshot);
              return (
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
                    <div className="rp-approval__row-status">
                      <span
                        className="rp-approval__badge"
                        data-state={effectiveState.toLowerCase()}
                      >
                        {stateLabel(effectiveState, ko)}
                      </span>
                      {active && (
                        <span
                          className={`rp-approval__countdown${expired ? " rp-approval__countdown--expired" : ""}`}
                          aria-label={ko ? `남은 시간 ${remaining}` : `Time remaining ${remaining}`}
                        >
                          {remaining}
                        </span>
                      )}
                    </div>
                  </div>
                  <DetailFields item={item} ko={ko} timestamp="datetime" />
                  {showRevoke && (
                    <div className="rp-approval__actions">
                      <button
                        type="button"
                        className="rp-approval__button"
                        onClick={(event) => (
                          requestConfirm(item, "revoke", event.currentTarget)
                        )}
                        disabled={!canRevokeNow}
                      >
                        {ko ? "철회" : "Revoke"}
                      </button>
                      {busy?.requestId === item.requestId && (
                        <span className="rp-approval__working" role="status">
                          {ko ? "처리 중…" : "Processing…"}
                        </span>
                      )}
                    </div>
                  )}
                  {revokeReason && <p className="rp-approval__reason">{revokeReason}</p>}
                  {confirmation && renderConfirmation(item, confirmation)}
                </li>
              );
            })}
          </ul>
        ) : snapshot ? (
          <p className="rp-approval__empty">
            {ko ? "기록이 없습니다." : "No history yet."}
          </p>
        ) : null}
        {showHistoryPager && (
          <nav
            className="rp-approval__pager"
            aria-label={ko ? "승인 기록 페이지" : "Approval history pages"}
          >
            <button
              ref={historyPreviousRef}
              type="button"
              className="rp-approval__button"
              onClick={() => goToHistoryPage("previous")}
              disabled={pagerLocked || !canPreviousHistory}
            >
              {ko ? "이전 기록 페이지" : "Previous history page"}
            </button>
            <button
              ref={historyNextRef}
              type="button"
              className="rp-approval__button"
              onClick={() => goToHistoryPage("next")}
              disabled={pagerLocked || !canNextHistory}
            >
              {ko ? "다음 기록 페이지" : "Next history page"}
            </button>
          </nav>
        )}
      </section>
    </section>
  );
}
