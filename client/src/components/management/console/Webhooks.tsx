import { useEffect, useRef, useState } from "react";
import { ConsoleError, useConsoleApi } from "./consoleApi";
import "./webhooks.css";

const ALLOWED_EVENTS = [
  "connection.requested",
  "connection.approved",
  "connection.revoked",
  "policy.publish",
  "policy.rollback",
  "access.set",
  "jobs.start",
  "jobs.cancel",
] as const;

type EventName = (typeof ALLOWED_EVENTS)[number];
type DeliveryStatus = "queued" | "delivering" | "sent" | "failed";
type Destination = {
  id: string;
  label: string;
  masked: string;
};
type Endpoint = {
  id: string;
  label: string;
  masked: string;
  enabled: boolean;
  events: EventName[];
  updatedAt: number;
  requiresSave: boolean;
};
type Delivery = {
  id: string;
  endpoint: string;
  event: string;
  status: DeliveryStatus;
  at: number;
  code: number | null;
  reason: string | null;
  test: boolean;
  destinationChanged: boolean;
};
type WebhookList = {
  version: number;
  destinations: Destination[];
  events: EventName[];
  endpoints: Endpoint[];
  deliveries: Delivery[];
};
type Editor = { id: string; enabled: boolean; events: EventName[]; existing: boolean; baseVersion: number };
type TestDraft = {
  id: string;
  event: string;
  confirmed: boolean;
  baseVersion: number;
  requestId: string | null;
  unknown: boolean;
};
type Receipt = {
  id: string;
  status: DeliveryStatus | null;
  code: number | null;
  reason: string | null;
};
type TestResult = {
  receiptId: string;
  endpointId: string;
  event: string;
  receipt: Receipt | null;
  listVersion: number;
  settled: Receipt | null;
};
type MutationOutcome = { ok: boolean; receiptId: string | null };
type Problem =
  | "freshMfa"
  | "forbidden"
  | "disallowed"
  | "stale"
  | "invalid"
  | "queueFull"
  | "requestRetired"
  | "requestExpired"
  | "requestMismatch"
  | "failed";
type OpsErrorKind = "queueFull" | "requestRetired" | "requestExpired" | "requestMismatch";
type Notice = "saved" | "deleted" | "toggled" | "testQueued";

class InvalidResponseError extends Error {
  constructor() {
    super("invalid-response");
    this.name = "InvalidResponseError";
  }
}

function normalizeErrorCode(code: string): string {
  return code.trim().toLowerCase().replace(/[_\s]+/g, "-");
}

function opsErrorKind(error: unknown): OpsErrorKind | null {
  if (!(error instanceof ConsoleError)) return null;
  const code = normalizeErrorCode(error.code);
  if (code === "queue-full") return "queueFull";
  if (code === "request-retired") return "requestRetired";
  if (code === "request-expired") return "requestExpired";
  if (code === "request-mismatch") return "requestMismatch";
  return null;
}

function isOpsError(error: unknown): boolean {
  return opsErrorKind(error) !== null;
}

function matchesTestDraft(current: TestDraft, draft: TestDraft): boolean {
  return (
    current.id === draft.id &&
    current.event === draft.event &&
    current.requestId !== null &&
    current.requestId === draft.requestId &&
    current.baseVersion === draft.baseVersion
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEventName(value: string): value is EventName {
  return (ALLOWED_EVENTS as readonly string[]).includes(value);
}

function obj(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new InvalidResponseError();
  return value;
}

function arr(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new InvalidResponseError();
  return value;
}

function str(value: unknown): string {
  if (typeof value !== "string") throw new InvalidResponseError();
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== "boolean") throw new InvalidResponseError();
  return value;
}

function num(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new InvalidResponseError();
  return value;
}

function nullableNum(value: unknown): number | null {
  return value === null ? null : num(value);
}

function nullableStr(value: unknown): string | null {
  return value === null ? null : str(value);
}

function optionalBool(value: unknown): boolean {
  return value === undefined ? false : bool(value);
}

function eventList(value: unknown): EventName[] {
  const events: EventName[] = [];
  for (const item of arr(value)) {
    const event = str(item);
    if (isEventName(event) && !events.includes(event)) events.push(event);
  }
  return events;
}

function mapDeliveryStatus(value: unknown): DeliveryStatus {
  const status = str(value);
  if (status !== "queued" && status !== "delivering" && status !== "sent" && status !== "failed") {
    throw new InvalidResponseError();
  }
  return status;
}

function mapList(value: unknown): WebhookList {
  const root = obj(value);
  return {
    version: num(root.version),
    destinations: arr(root.destinations).map((item) => {
      const r = obj(item);
      return {
        id: str(r.id),
        label: str(r.label),
        masked: str(r.masked),
      };
    }),
    events: eventList(root.events),
    endpoints: arr(root.endpoints).map((item) => {
      const r = obj(item);
      return {
        id: str(r.id),
        label: str(r.label),
        masked: str(r.masked),
        enabled: bool(r.enabled),
        events: eventList(r.events),
        updatedAt: num(r.updatedAt),
        requiresSave: optionalBool(r.requiresSave),
      };
    }),
    deliveries: arr(root.deliveries).map((item) => {
      const r = obj(item);
      const status = mapDeliveryStatus(r.status);
      const code = nullableNum(r.code);
      const reason = nullableStr(r.reason);
      if (reason !== null && status !== "failed") throw new InvalidResponseError();
      return {
        id: str(r.id),
        endpoint: str(r.endpoint),
        event: str(r.event),
        status,
        at: num(r.at),
        code,
        reason,
        test: optionalBool(r.test),
        destinationChanged: optionalBool(r.destinationChanged),
      };
    }),
  };
}

function mapReceipt(value: unknown): Receipt | null {
  if (value === undefined || value === null) return null;
  const r = obj(value);
  const id = str(r.id);
  if (id === "") return null;
  const status = r.status === undefined ? null : mapDeliveryStatus(r.status);
  const code = r.code === undefined ? null : nullableNum(r.code);
  const reason = r.reason === undefined ? null : nullableStr(r.reason);
  if (reason !== null && status !== "failed") throw new InvalidResponseError();
  return { id, status, code, reason };
}

function receiptFromResponse(value: unknown): Receipt | null {
  const root = obj(value);
  if (!("receipt" in root) || root.receipt === undefined || root.receipt === null) return null;
  return mapReceipt(root.receipt);
}

function isSettledStatus(status: DeliveryStatus | null): boolean {
  return status === "sent" || status === "failed";
}

function receiptFromDelivery(delivery: Delivery): Receipt {
  return { id: delivery.id, status: delivery.status, code: delivery.code, reason: delivery.reason };
}

function sameReceipt(a: Receipt | null, b: Receipt | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.id === b.id && a.status === b.status && a.code === b.code && a.reason === b.reason;
}

function latestSettledReceipt(existing: Receipt | null, candidate: Receipt | null): Receipt | null {
  if (candidate === null || !isSettledStatus(candidate.status)) return existing;
  return sameReceipt(existing, candidate) ? existing : candidate;
}

function findReceiptDelivery(
  deliveries: Delivery[],
  result: Pick<TestResult, "receiptId" | "endpointId" | "event">,
): Delivery | null {
  return (
    deliveries.find(
      (delivery) =>
        delivery.id === result.receiptId &&
        (result.endpointId === "" || delivery.endpoint === result.endpointId) &&
        (result.event === "" || delivery.event === result.event),
    ) ?? null
  );
}

type FailureKind =
  | "queueFull"
  | "unavailable503"
  | "redirect"
  | "http"
  | "timeout"
  | "network"
  | "unknown";

function classifyFailure(code: number | null, reason: string | null): FailureKind {
  const raw = (reason ?? "").toLowerCase();
  if (/(^|[^a-z0-9])queue[-_ ]?full([^a-z0-9]|$)/.test(raw)) return "queueFull";
  if (code === 503 || /(^|[^0-9])503([^0-9]|$)|service[-_ ]?unavailable|unavailable/.test(raw)) {
    return "unavailable503";
  }
  if ((code !== null && code >= 300 && code < 400) || raw.includes("redirect")) return "redirect";
  if (/time[-_ ]?out|timeout/.test(raw)) return "timeout";
  if (/dns|connect|network|refused|unreachable|tls|socket|reset/.test(raw)) return "network";
  if (code !== null && (code < 200 || code >= 400)) return "http";
  return "unknown";
}

function classifyError(error: unknown): Problem {
  if (error instanceof InvalidResponseError) return "invalid";
  if (error instanceof ConsoleError) {
    const ops = opsErrorKind(error);
    if (ops !== null) return ops;
    const code = error.code.toLowerCase();
    if (code === "fresh-mfa-required" || code === "fresh_mfa_required") return "freshMfa";
    if (error.status === 409 || code === "stale-scope" || code === "stale-session" || /stale|conflict/.test(code)) {
      return "stale";
    }
    if (/disallow|not[-_ ]?allowed|forbidden[-_ ]action/.test(code)) return "disallowed";
    if (error.status === 403 || error.status === 401 || code === "forbidden" || code === "unauthorized") {
      return "forbidden";
    }
    if (code === "malformed-response" || code === "unexpected-status") return "invalid";
    return "failed";
  }
  return "failed";
}

function resetsScope(error: unknown): boolean {
  return (
    error instanceof ConsoleError &&
    (error.status === 401 || error.status === 403)
  );
}

function isStaleConflict(error: unknown): boolean {
  if (!(error instanceof ConsoleError)) return false;
  if (isOpsError(error)) return false;
  const code = normalizeErrorCode(error.code);
  return (
    error.status === 409 ||
    code === "stale-scope" ||
    code === "stale-session" ||
    code.includes("conflict")
  );
}

function isScopeLost(error: unknown): boolean {
  if (!(error instanceof ConsoleError)) return false;
  const code = normalizeErrorCode(error.code);
  return (
    code === "stale-scope" ||
    code === "stale-session" ||
    /^(scope|actor|role)-(changed|lost)$/.test(code) ||
    /^(role|actor|scope)-(revoked|removed)$/.test(code) ||
    code === "state-lost"
  );
}

function isTemporaryFailure(error: unknown): boolean {
  if (error instanceof InvalidResponseError) return true;
  if (!(error instanceof ConsoleError)) return true;
  if (resetsScope(error) || isScopeLost(error) || isStaleConflict(error)) return false;
  const ops = opsErrorKind(error);
  if (ops === "queueFull") return true;
  if (ops !== null) return false;
  const code = error.code.toLowerCase();
  if (error.status === 404 || /not[-_ ]?found|removed|missing|gone|deleted|lost/.test(code)) {
    return false;
  }
  if (error.status === 503 || error.status === 408 || error.status === 425 || error.status === 429) {
    return true;
  }
  if (typeof error.status !== "number" || error.status === 0) return true;
  if (error.status >= 500) return true;
  if (error.status >= 300 && error.status < 400) return true;
  return (
    code === "unavailable" ||
    /time[-_ ]?out|timeout|network|abort|unknown|invalid|malformed|unexpected|service[-_ ]?unavailable|temporarily[-_ ]?unavailable/.test(
      code,
    )
  );
}

function isRemovedOrUnavailable(error: unknown): boolean {
  if (!(error instanceof ConsoleError)) return false;
  if (isOpsError(error)) return false;
  if (isTemporaryFailure(error)) return false;
  const code = error.code.toLowerCase();
  return (
    error.status === 404 ||
    /not[-_ ]?found|removed|missing|gone|deleted|lost|unavailable/.test(code)
  );
}

function isExpiredClaim(reason: string | null): boolean {
  if (reason === null) return false;
  return /(^|[^a-z0-9])claim[-_ ]?expired([^a-z0-9]|$)/i.test(reason);
}

function isAmbiguousTestFailure(error: unknown): boolean {
  if (error instanceof InvalidResponseError) return true;
  if (!(error instanceof ConsoleError)) return true;
  if (opsErrorKind(error) !== null) return false;
  if (
    resetsScope(error) ||
    isScopeLost(error) ||
    isStaleConflict(error) ||
    isRemovedOrUnavailable(error)
  ) {
    return false;
  }
  const code = error.code.toLowerCase();
  if (typeof error.status !== "number" || error.status === 0) return true;
  if (error.status === 408 || error.status === 425) return true;
  if (error.status >= 300 && error.status < 400) return true;
  if (error.status >= 500) return true;
  return /time[-_ ]?out|network|abort|unknown|unavailable|invalid/.test(code);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function formatTime(ms: number, ko: boolean): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  try {
    return date.toLocaleString(ko ? "ko-KR" : "en-US", { dateStyle: "medium", timeStyle: "short" });
  } catch {
    return date.toLocaleString();
  }
}

const EN = {
  title: "Webhooks",
  subtitle: "Subscribe provisioned destinations to approved events and follow every delivery.",
  count: (active: number, total: number) =>
    `${active} active / ${total} ${total === 1 ? "endpoint" : "endpoints"}`,
  add: "Add endpoint",
  refresh: "Refresh",
  loading: "Loading…",
  test: "Test alert",
  testUnsupported: "Test unavailable: enable a destination with at least one event.",
  testSaveRequired: "Save destination changes before queueing a test.",
  destinationSaveRequired:
    "This endpoint has unsaved destination changes. Save to apply them before testing or toggling.",
  endpointSaveRequired: "This endpoint has unsaved destination changes. Save it before toggling or testing.",
  toggleBlockedSave: "Save this endpoint before toggling it.",
  missingDestinationHint: "Its destination is missing. Only deletion is available.",
  missingDestinationDeleteOnly: "Delete this endpoint; its destination is missing.",
  testBadge: "Test",
  testTitle: "Test alert preview",
  testHint: "Queue a test delivery to verify the destination. No payload is sent from this page.",
  testEndpoint: "Active destination",
  testEvent: "Event",
  chooseEvent: "Choose an event.",
  testPreview: (label: string, masked: string, id: string, event: string) =>
    `Test “${event}” will be queued for ${label} (${masked}; ${id}). Delivery is asynchronous; check delivery history for the real status.`,
  previewFields: {
    id: "Delivery ID",
    event: "Event",
    auditId: "Audit ID",
    at: "Queued at",
  },
  eventLabels: {
    "connection.requested": "Connection requested",
    "connection.approved": "Connection approved",
    "connection.revoked": "Connection revoked",
    "policy.publish": "Policy published",
    "policy.rollback": "Policy rolled back",
    "access.set": "Access updated",
    "jobs.start": "Job started",
    "jobs.cancel": "Job cancelled",
  } satisfies Record<EventName, string>,
  testConfirm: "I confirm I want to queue this test delivery.",
  testQueue: "Queue test",
  testQueueing: "Queueing…",
  receiptId: "Receipt ID",
  testReceiptTitle: "Test request confirmed",
  testReceiptHint:
    "The gateway returned this receipt. Delivery is asynchronous; check delivery history for its current status.",
  testUnknownTitle: "Test delivery status unknown",
  testUnknown:
    "The gateway did not return a receipt. The test may still have been queued. The list was reloaded without resending; re-confirm to retry with the same request ID.",
  listUnavailableHint:
    "The webhook list is not currently verified. Save, delete, toggle, add, edit, and test actions are disabled until a manual refresh succeeds.",
  receiptStale:
    "Stale: the webhook list is not currently verified. Refresh to confirm this receipt against the current list.",
  statusUnknown: "Result unknown",
  claimExpiredUnknown:
    "Delivery result unknown: the delivery claim expired, so a remote failure is not confirmed.",
  noActiveDestination: "No active destination with a subscribed event.",
  cancel: "Cancel",
  save: "Save",
  saving: "Saving…",
  edit: "Edit",
  delete: "Delete",
  enabled: "Enabled",
  disabled: "Disabled",
  toggleOn: "Enable",
  toggleOff: "Disable",
  events: "Events",
  noEvents: "No events subscribed",
  updated: "Updated",
  emptyNoDestinationsTitle: "No destinations available",
  emptyNoDestinations:
    "No webhook destinations have been provisioned. Provision one on the gateway before subscribing.",
  emptyNoEndpointsTitle: "No subscriptions yet",
  emptyNoEndpoints: "Choose a provisioned destination and subscribe it to approved events.",
  addUnavailableNoDestination: "No provisioned destinations are available.",
  addUnavailableAllUsed: "All provisioned destinations are already subscribed.",
  editorAddTitle: "Add endpoint",
  editorEditTitle: "Edit endpoint",
  destination: "Destination",
  destinationId: "Destination ID",
  endpointPreview: "Endpoint preview",
  subscribedEvents: "Subscribed events",
  noEventsAvailable: "No events are available.",
  selectEventHint: "Select at least one event.",
  deliveriesTitle: "Delivery history",
  deliveriesEmpty: "No deliveries yet.",
  noReason: "No reason provided",
  unknownEndpoint: "Unknown destination",
  destinationChangedHint: "Destination changed since this delivery; showing endpoint ID only.",
  failures: {
    queueFull: "The destination delivery queue is full.",
    unavailable503: "Destination temporarily unavailable (HTTP 503).",
    redirect: (code: number | null) =>
      code !== null
        ? `Destination responded with a redirect (HTTP ${code}); redirects are not followed.`
        : "Destination responded with a redirect; redirects are not followed.",
    http: (code: number) => `Destination returned an HTTP ${code} error.`,
    timeout: "The delivery timed out.",
    network: "The destination could not be reached.",
    unknown: "The delivery failed.",
  },
  status: {
    queued: "Queued",
    delivering: "Delivering",
    sent: "Sent",
    failed: "Failed",
  } satisfies Record<DeliveryStatus, string>,
  problems: {
    freshMfa: "Fresh verification is required. Complete it, then refresh this page.",
    forbidden: "You do not have permission to manage webhooks.",
    disallowed: "This action is not allowed for the selected endpoint or event.",
    stale: "The webhook configuration changed. Refresh and try again.",
    invalid: "The gateway returned an unexpected webhook response.",
    queueFull:
      "The destination test queue is full, so the test was not accepted. Confirm again to retry with the same request ID.",
    requestRetired:
      "The test request was retired and cannot be retried with the same request ID. Confirm again to queue a new test with a new request ID.",
    requestExpired:
      "The test request expired and cannot be retried with the same request ID. Confirm again to queue a new test with a new request ID.",
    requestMismatch:
      "The test request ID did not match the gateway record. Confirm again to queue a new test with a new request ID.",
    failed: "The webhook request failed. Nothing was retried automatically.",
  } satisfies Record<Problem, string>,
  freshMfaAction: "Open fresh verification",
  notices: {
    saved: "Endpoint saved.",
    deleted: "Endpoint deleted.",
    toggled: "Endpoint updated.",
    testQueued: "Test request confirmed. Check delivery history for its status.",
  } satisfies Record<Notice, string>,
};

const KO: typeof EN = {
  title: "웹훅",
  subtitle: "프로비저닝된 대상을 승인된 이벤트에 구독하고 모든 전달을 확인합니다.",
  count: (active: number, total: number) => `활성 ${active} / 전체 ${total}개`,
  add: "엔드포인트 추가",
  refresh: "새로고침",
  loading: "불러오는 중…",
  test: "테스트 알림",
  testUnsupported: "테스트 불가: 이벤트가 하나 이상 있는 활성 대상을 활성화하세요.",
  testSaveRequired: "테스트를 대기열에 등록하기 전에 대상 변경 사항을 저장하세요.",
  destinationSaveRequired:
    "이 엔드포인트에 저장되지 않은 대상 변경 사항이 있습니다. 테스트 또는 활성화 전에 저장하여 적용하세요.",
  endpointSaveRequired: "이 엔드포인트에 저장되지 않은 대상 변경 사항이 있습니다. 활성화/비활성화 또는 테스트 전에 저장하세요.",
  toggleBlockedSave: "활성화 상태를 변경하기 전에 이 엔드포인트를 저장하세요.",
  missingDestinationHint: "대상이 누락되었습니다. 삭제만 가능합니다.",
  missingDestinationDeleteOnly: "대상이 누락되었으므로 이 엔드포인트를 삭제하세요.",
  testBadge: "테스트",
  testTitle: "테스트 알림 미리보기",
  testHint: "대상을 확인하기 위해 테스트 전달을 대기열에 등록합니다. 이 페이지에서는 페이로드를 보내지 않습니다.",
  testEndpoint: "활성 대상",
  testEvent: "이벤트",
  chooseEvent: "이벤트를 선택하세요.",
  testPreview: (label: string, masked: string, id: string, event: string) =>
    `“${event}” 테스트가 ${label} (${masked}; ${id})에 대기열에 등록됩니다. 전달은 비동기이며 실제 상태는 전달 기록에서 확인하세요.`,
  previewFields: {
    id: "전달 ID",
    event: "이벤트",
    auditId: "감사 ID",
    at: "대기열 등록 시각",
  },
  eventLabels: {
    "connection.requested": "연결 요청됨",
    "connection.approved": "연결 승인됨",
    "connection.revoked": "연결 해지됨",
    "policy.publish": "정책 게시됨",
    "policy.rollback": "정책 롤백됨",
    "access.set": "접근 권한 설정됨",
    "jobs.start": "작업 시작됨",
    "jobs.cancel": "작업 취소됨",
  } satisfies Record<EventName, string>,
  testConfirm: "이 테스트 전달을 대기열에 등록하는 것을 확인합니다.",
  testQueue: "테스트 대기열 등록",
  testQueueing: "대기열 등록 중…",
  receiptId: "영수증 ID",
  testReceiptTitle: "테스트 요청 확인됨",
  testReceiptHint:
    "게이트웨이가 이 영수증을 반환했습니다. 전달은 비동기이며 현재 상태는 전달 기록에서 확인하세요.",
  testUnknownTitle: "테스트 전달 상태 알 수 없음",
  testUnknown:
    "게이트웨이가 영수증을 반환하지 않았습니다. 테스트가 여전히 대기열에 등록되었을 수 있습니다. 다시 보내지 않고 목록을 새로고침했습니다. 같은 요청 ID로 다시 시도하려면 다시 확인하세요.",
  listUnavailableHint:
    "웹훅 목록이 현재 확인되지 않았습니다. 수동 새로고침이 성공할 때까지 저장, 삭제, 활성화, 추가, 편집, 테스트 작업이 비활성화됩니다.",
  receiptStale:
    "오래된 정보: 웹훅 목록이 현재 확인되지 않았습니다. 현재 목록과 대조하려면 새로고침하세요.",
  statusUnknown: "결과 알 수 없음",
  claimExpiredUnknown:
    "전달 결과 알 수 없음: 전달 클레임이 만료되어 원격 실패를 확인할 수 없습니다.",
  noActiveDestination: "구독된 이벤트가 있는 활성 대상이 없습니다.",
  cancel: "취소",
  save: "저장",
  saving: "저장 중…",
  edit: "편집",
  delete: "삭제",
  enabled: "활성",
  disabled: "비활성",
  toggleOn: "활성화",
  toggleOff: "비활성화",
  events: "이벤트",
  noEvents: "구독된 이벤트 없음",
  updated: "업데이트",
  emptyNoDestinationsTitle: "사용 가능한 대상 없음",
  emptyNoDestinations:
    "프로비저닝된 웹훅 대상이 없습니다. 구독하려면 게이트웨이에서 대상을 먼저 프로비저닝하세요.",
  emptyNoEndpointsTitle: "아직 구독 없음",
  emptyNoEndpoints: "프로비저닝된 대상을 선택해 승인된 이벤트를 구독하세요.",
  addUnavailableNoDestination: "프로비저닝된 대상이 없습니다.",
  addUnavailableAllUsed: "모든 프로비저닝된 대상이 이미 구독되어 있습니다.",
  editorAddTitle: "엔드포인트 추가",
  editorEditTitle: "엔드포인트 편집",
  destination: "대상",
  destinationId: "대상 ID",
  endpointPreview: "엔드포인트 미리보기",
  subscribedEvents: "구독 이벤트",
  noEventsAvailable: "사용 가능한 이벤트가 없습니다.",
  selectEventHint: "이벤트를 하나 이상 선택하세요.",
  deliveriesTitle: "전달 기록",
  deliveriesEmpty: "아직 전달 기록이 없습니다.",
  noReason: "사유 없음",
  unknownEndpoint: "알 수 없는 대상",
  destinationChangedHint: "전달 이후 대상이 변경되어 엔드포인트 ID만 표시합니다.",
  failures: {
    queueFull: "대상의 전달 대기열이 가득 찼습니다.",
    unavailable503: "대상을 일시적으로 사용할 수 없습니다(HTTP 503).",
    redirect: (code: number | null) =>
      code !== null
        ? `대상이 리디렉션(HTTP ${code})으로 응답했습니다. 리디렉션은 따라가지 않습니다.`
        : "대상이 리디렉션으로 응답했습니다. 리디렉션은 따라가지 않습니다.",
    http: (code: number) => `대상이 HTTP ${code} 오류를 반환했습니다.`,
    timeout: "전달 시간이 초과되었습니다.",
    network: "대상에 연결할 수 없습니다.",
    unknown: "전달에 실패했습니다.",
  },
  status: {
    queued: "대기 중",
    delivering: "전달 중",
    sent: "전송됨",
    failed: "실패",
  },
  problems: {
    freshMfa: "신규 인증이 필요합니다. 인증을 완료한 뒤 이 페이지를 새로고침하세요.",
    forbidden: "웹훅을 관리할 권한이 없습니다.",
    disallowed: "선택한 엔드포인트 또는 이벤트에 허용되지 않는 작업입니다.",
    stale: "웹훅 구성이 변경되었습니다. 새로고침 후 다시 시도하세요.",
    invalid: "게이트웨이가 예상치 못한 웹훅 응답을 반환했습니다.",
    queueFull:
      "대상 테스트 대기열이 가득 차 테스트가 접수되지 않았습니다. 같은 요청 ID로 다시 시도하려면 다시 확인하세요.",
    requestRetired:
      "테스트 요청이 폐기되어 같은 요청 ID로 다시 시도할 수 없습니다. 새 요청 ID로 새 테스트를 등록하려면 다시 확인하세요.",
    requestExpired:
      "테스트 요청이 만료되어 같은 요청 ID로 다시 시도할 수 없습니다. 새 요청 ID로 새 테스트를 등록하려면 다시 확인하세요.",
    requestMismatch:
      "테스트 요청 ID가 게이트웨이 기록과 일치하지 않습니다. 새 요청 ID로 새 테스트를 등록하려면 다시 확인하세요.",
    failed: "웹훅 요청에 실패했습니다. 자동으로 재시도하지 않았습니다.",
  },
  freshMfaAction: "신규 인증 열기",
  notices: {
    saved: "엔드포인트를 저장했습니다.",
    deleted: "엔드포인트를 삭제했습니다.",
    toggled: "엔드포인트를 업데이트했습니다.",
    testQueued: "테스트 요청이 확인되었습니다. 상태는 전달 기록에서 확인하세요.",
  },
};

function eventLabel(event: string, copy: typeof EN): string {
  return (copy.eventLabels as Record<string, string>)[event] ?? event;
}

function failureText(code: number | null, reason: string | null, copy: typeof EN): string {
  if (code === null && reason === null) return copy.noReason;
  const kind = classifyFailure(code, reason);
  if (kind === "queueFull") return copy.failures.queueFull;
  if (kind === "unavailable503") return copy.failures.unavailable503;
  if (kind === "redirect") return copy.failures.redirect(code);
  if (kind === "timeout") return copy.failures.timeout;
  if (kind === "network") return copy.failures.network;
  if (kind === "http" && code !== null) return copy.failures.http(code);
  return copy.failures.unknown;
}

export function Webhooks({ ko }: { ko: boolean }) {
  const api = useConsoleApi();
  const copy = ko ? KO : EN;
  const [scopeApi, setScopeApi] = useState(() => api);
  const [data, setData] = useState<WebhookList | null>(null);
  const [listLive, setListLive] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [test, setTest] = useState<TestDraft | null>(null);
  const [testResult, setTestResult] = useState<TestResult | null>(null);
  const [receiptIds, setReceiptIds] = useState<string[]>([]);
  const scopeGen = useRef(0);
  const opGen = useRef(0);
  const controllers = useRef<Set<AbortController>>(new Set());
  const busyRef = useRef<string | null>(null);
  const dataVersionRef = useRef<number | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const scopeAligned = api === scopeApi;

  const abortAll = () => {
    for (const controller of controllers.current) controller.abort();
    controllers.current.clear();
  };

  const isCurrent = (
    scopeGeneration: number,
    operationGeneration: number,
    controller: AbortController,
  ): boolean =>
    !controller.signal.aborted &&
    scopeGeneration === scopeGen.current &&
    operationGeneration === opGen.current &&
    apiRef.current === scopeApi;

  const clearScopeState = (nextProblem: Problem | null, nextLoading: boolean) => {
    scopeGen.current += 1;
    opGen.current += 1;
    abortAll();
    busyRef.current = null;
    dataVersionRef.current = null;
    setData(null);
    setListLive(false);
    setEditor(null);
    setTest(null);
    setTestResult(null);
    setReceiptIds([]);
    setNotice(null);
    setBusy(null);
    setProblem(nextProblem);
    setLoading(nextLoading);
  };

  const applyList = (next: WebhookList) => {
    const versionChanged =
      dataVersionRef.current !== null && dataVersionRef.current !== next.version;
    dataVersionRef.current = next.version;
    setListLive(true);
    setEditor((current) => {
      if (!current) return current;
      if (versionChanged) return null;
      const destination = next.destinations.some((item) => item.id === current.id);
      if (!destination) return null;
      if (current.existing) {
        return next.endpoints.some((item) => item.id === current.id) ? current : null;
      }
      return next.endpoints.some((item) => item.id === current.id) ? null : current;
    });
    setTest((current) => {
      if (!current) return current;
      if (versionChanged) return null;
      const endpoint = next.endpoints.find((item) => item.id === current.id);
      const destination = next.destinations.some((item) => item.id === current.id);
      if (!endpoint || !destination) return null;
      if (current.unknown) {
        if (current.requestId === null || current.baseVersion !== next.version) return null;
        const eventAllowed =
          isEventName(current.event) &&
          next.events.includes(current.event) &&
          endpoint.events.includes(current.event);
        if (!endpoint.enabled || endpoint.requiresSave || !eventAllowed) return null;
        return { ...current, confirmed: false };
      }
      return current;
    });
    setTestResult((current) => {
      if (!current) return current;
      const matching = findReceiptDelivery(next.deliveries, current);
      if (!matching) return current;
      const settled = latestSettledReceipt(current.settled, receiptFromDelivery(matching));
      return settled === current.settled ? current : { ...current, settled };
    });
    setData(next);
  };

  const fail = (error: unknown, generation: number, clearBusy: boolean): void => {
    if (generation !== scopeGen.current) return;
    const next = classifyError(error);
    setListLive(false);
    if (resetsScope(error) || isScopeLost(error)) {
      clearScopeState(next, false);
      return;
    }
    if (isStaleConflict(error) || isRemovedOrUnavailable(error)) {
      setEditor(null);
      setTest(null);
    }
    setProblem(next);
    if (clearBusy) {
      busyRef.current = null;
      setBusy(null);
    }
    setLoading(false);
  };

  useEffect(() => {
    if (api === scopeApi) return;
    clearScopeState(null, true);
    setScopeApi(() => api);
  }, [api, scopeApi]);

  useEffect(() => {
    return () => {
      scopeGen.current += 1;
      opGen.current += 1;
      abortAll();
    };
  }, []);

  useEffect(() => {
    const generation = scopeGen.current;
    const operation = ++opGen.current;
    const controller = new AbortController();
    controllers.current.add(controller);
    setLoading(true);
    setProblem(null);
    scopeApi<unknown>("webhook.list", {}, controller.signal)
      .then((raw) => {
        if (!isCurrent(generation, operation, controller)) return;
        applyList(mapList(raw));
      })
      .catch((error: unknown) => {
        if (!isCurrent(generation, operation, controller)) return;
        fail(error, generation, false);
      })
      .finally(() => {
        controllers.current.delete(controller);
        if (isCurrent(generation, operation, controller)) setLoading(false);
      });
    return () => {
      controller.abort();
      controllers.current.delete(controller);
    };
  }, [scopeApi]);

  if (!scopeAligned) {
    return (
      <section className="webhooks" aria-labelledby="webhooks-title">
        <header className="webhooks__head">
          <div className="webhooks__intro">
            <h2 id="webhooks-title">{copy.title}</h2>
            <p className="webhooks__subtitle">{copy.subtitle}</p>
          </div>
          <div className="webhooks__actions">
            <span className="webhooks__count" aria-live="polite">
              …
            </span>
            <button type="button" className="webhooks__btn" disabled>
              {copy.loading}
            </button>
          </div>
        </header>
        <p className="webhooks__empty">{copy.loading}</p>
      </section>
    );
  }

  const refresh = async () => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (busyRef.current !== null || loading) return;
    const generation = scopeGen.current;
    const operation = ++opGen.current;
    const controller = new AbortController();
    controllers.current.add(controller);
    setEditor(null);
    setTest((current) =>
      current && current.unknown && current.requestId !== null
        ? { ...current, confirmed: false }
        : null,
    );
    setNotice(null);
    setProblem(null);
    setListLive(false);
    setLoading(true);
    try {
      const raw = await scopeApi<unknown>("webhook.list", {}, controller.signal);
      if (!isCurrent(generation, operation, controller)) return;
      applyList(mapList(raw));
    } catch (error) {
      if (!isCurrent(generation, operation, controller)) return;
      fail(error, generation, false);
    } finally {
      controllers.current.delete(controller);
      if (isCurrent(generation, operation, controller)) setLoading(false);
    }
  };

  const reloadList = async (
    generation: number,
    nextProblem: Problem | null,
    invalidateDrafts: boolean,
  ): Promise<void> => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (generation !== scopeGen.current) return;
    const operation = ++opGen.current;
    const controller = new AbortController();
    controllers.current.add(controller);
    busyRef.current = null;
    setBusy(null);
    if (invalidateDrafts) {
      setEditor(null);
      setTest(null);
    }
    setLoading(true);
    setProblem(nextProblem);
    setNotice(null);
    try {
      const raw = await scopeApi<unknown>("webhook.list", {}, controller.signal);
      if (!isCurrent(generation, operation, controller)) return;
      applyList(mapList(raw));
    } catch (error) {
      if (!isCurrent(generation, operation, controller)) return;
      if (isAbortError(error) && controller.signal.aborted) return;
      const next = classifyError(error);
      setListLive(false);
      if (resetsScope(error) || isScopeLost(error)) {
        clearScopeState(next, false);
        return;
      }
      if (isStaleConflict(error) || isRemovedOrUnavailable(error)) {
        setEditor(null);
        setTest(null);
      }
      setProblem(next);
    } finally {
      controllers.current.delete(controller);
      if (isCurrent(generation, operation, controller)) setLoading(false);
    }
  };

  const mutate = async (
    key: string,
    action: string,
    payload: Record<string, unknown>,
    done: Notice,
    testRequest?: { draft: TestDraft; endpointId: string; event: string },
  ): Promise<MutationOutcome> => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return { ok: false, receiptId: null };
    if (!listLive || busyRef.current !== null || loading) return { ok: false, receiptId: null };
    const generation = scopeGen.current;
    const operation = ++opGen.current;
    const controller = new AbortController();
    controllers.current.add(controller);
    busyRef.current = key;
    setBusy(key);
    setProblem(null);
    setNotice(null);
    let outcome: MutationOutcome = { ok: false, receiptId: null };
    let needsReload: { problem: Problem | null; invalidate: boolean } | null = null;
    try {
      const raw = await scopeApi<unknown>(action, payload, controller.signal);
      if (!isCurrent(generation, operation, controller)) return outcome;
      const nextData = mapList(raw);
      const receipt = action === "webhook.test" ? receiptFromResponse(raw) : null;
      if (action === "webhook.test" && receipt === null) throw new InvalidResponseError();
      applyList(nextData);
      if (action === "webhook.test" && receipt !== null) {
        setReceiptIds((current) => (current.includes(receipt.id) ? current : [...current, receipt.id]));
        const identity = {
          receiptId: receipt.id,
          endpointId: testRequest?.endpointId ?? "",
          event: testRequest?.event ?? "",
        };
        const matched = findReceiptDelivery(nextData.deliveries, identity);
        let settled = latestSettledReceipt(null, receipt);
        if (matched) settled = latestSettledReceipt(settled, receiptFromDelivery(matched));
        setTestResult({
          ...identity,
          receipt,
          listVersion: nextData.version,
          settled,
        });
      }
      setNotice(done);
      outcome = { ok: true, receiptId: receipt?.id ?? null };
    } catch (error) {
      if (!isCurrent(generation, operation, controller)) return outcome;
      if (isAbortError(error) && controller.signal.aborted) return outcome;
      const next = classifyError(error);
      if (resetsScope(error) || isScopeLost(error)) {
        clearScopeState(next, false);
        return outcome;
      }
      const ops = opsErrorKind(error);
      if (action === "webhook.test" && ops !== null) {
        setTest((current) => {
          if (!current || !testRequest || !matchesTestDraft(current, testRequest.draft)) {
            return current;
          }
          if (ops === "queueFull") {
            return { ...current, confirmed: false, unknown: false };
          }
          return { ...current, confirmed: false, unknown: false, requestId: null };
        });
        setProblem(next);
      } else if (action === "webhook.test" && isAmbiguousTestFailure(error)) {
        setListLive(false);
        setTest((current) => {
          if (!current || !testRequest || !matchesTestDraft(current, testRequest.draft)) {
            return current;
          }
          return { ...current, confirmed: false, unknown: true };
        });
        setProblem(null);
        needsReload = { problem: null, invalidate: false };
      } else if (isStaleConflict(error) || isRemovedOrUnavailable(error)) {
        setListLive(false);
        setEditor(null);
        setTest(null);
        setProblem(next);
        needsReload = { problem: next, invalidate: true };
      } else {
        if (action === "webhook.test") {
          setTest((current) => (current ? { ...current, confirmed: false, unknown: false } : current));
        }
        setProblem(next);
      }
    } finally {
      controllers.current.delete(controller);
      if (isCurrent(generation, operation, controller)) {
        busyRef.current = null;
        setBusy(null);
      }
    }
    if (needsReload && generation === scopeGen.current) {
      await reloadList(generation, needsReload.problem, needsReload.invalidate);
    }
    return outcome;
  };

  const endpoints = data?.endpoints ?? [];
  const destinations = data?.destinations ?? [];
  const deliveries = data?.deliveries ?? [];
  const availableEvents = data
    ? ALLOWED_EVENTS.filter((event) => data.events.includes(event))
    : [];
  const configured = new Set(endpoints.map((endpoint) => endpoint.id));
  const destinationIds = new Set(destinations.map((destination) => destination.id));
  const missingDestinationIds = new Set(
    endpoints.filter((endpoint) => !destinationIds.has(endpoint.id)).map((endpoint) => endpoint.id),
  );
  const saveRequiredIds = new Set(
    endpoints.filter((endpoint) => endpoint.requiresSave).map((endpoint) => endpoint.id),
  );
  const availableDestinations = destinations.filter((destination) => !configured.has(destination.id));
  const activeEndpoints = endpoints.filter(
    (endpoint) => endpoint.enabled && endpoint.events.some((event) => availableEvents.includes(event)),
  );
  const testable = activeEndpoints.filter(
    (endpoint) => !saveRequiredIds.has(endpoint.id) && !missingDestinationIds.has(endpoint.id),
  );
  const blockedTestable = activeEndpoints.some((endpoint) => saveRequiredIds.has(endpoint.id));
  const missingActive = activeEndpoints.some((endpoint) => missingDestinationIds.has(endpoint.id));
  const enabledCount = endpoints.filter((endpoint) => endpoint.enabled).length;
  const testDisabledHint = !listLive
    ? copy.listUnavailableHint
    : testable.length > 0
      ? undefined
      : blockedTestable
        ? copy.testSaveRequired
        : missingActive
          ? copy.missingDestinationHint
          : copy.testUnsupported;

  const editorDestination = editor ? destinations.find((destination) => destination.id === editor.id) : undefined;
  const editorEndpoint = editor?.existing ? endpoints.find((endpoint) => endpoint.id === editor.id) : undefined;
  const editorLabel = editorEndpoint?.label ?? editorDestination?.label ?? "";
  const editorMasked = editorEndpoint?.masked ?? editorDestination?.masked ?? "";
  const editorAllowed = editor ? availableEvents.filter((event) => editor.events.includes(event)) : [];
  const editorDestinationBlocked = Boolean(editor?.existing && editorEndpoint?.requiresSave);
  const canSaveEditor =
    listLive &&
    editor !== null &&
    editor.id !== "" &&
    data !== null &&
    editor.baseVersion === data.version &&
    editorAllowed.length > 0 &&
    (editor.existing
      ? editorEndpoint !== undefined
      : availableDestinations.some((destination) => destination.id === editor.id)) &&
    !busy &&
    !loading;

  const selectedTest = test ? testable.find((endpoint) => endpoint.id === test.id) ?? null : null;
  const unresolvedTest =
    test !== null &&
    test.unknown &&
    test.requestId !== null &&
    data !== null &&
    test.baseVersion === data.version &&
    testable.some((endpoint) => endpoint.id === test.id);
  const testEvents = selectedTest
    ? availableEvents.filter((event) => selectedTest.events.includes(event))
    : [];
  const testEvent = test && testEvents.includes(test.event as EventName) ? test.event : "";
  const canQueueTest =
    listLive &&
    !!test &&
    !!selectedTest &&
    !!data &&
    test.baseVersion === data.version &&
    testEvent !== "" &&
    test.confirmed &&
    test.requestId !== null &&
    !busy &&
    !loading;

  let receiptDelivery: Receipt | null = null;
  if (testResult && listLive && data) {
    const matching = findReceiptDelivery(data.deliveries, testResult);
    const fromList = matching ? receiptFromDelivery(matching) : null;
    if (fromList !== null) {
      receiptDelivery = isSettledStatus(fromList.status)
        ? fromList
        : testResult.settled ?? fromList;
    } else {
      receiptDelivery = testResult.settled ?? testResult.receipt;
    }
  }
  const receiptStatus = receiptDelivery?.status ?? null;
  const receiptCode = receiptDelivery?.code ?? null;
  const receiptReason = receiptDelivery?.reason ?? null;
  const receiptClaimExpired = receiptStatus !== null && isExpiredClaim(receiptReason);
  const receiptOkCode = receiptCode !== null && receiptCode >= 200 && receiptCode < 300;
  const receiptFailed =
    receiptStatus !== null &&
    !receiptClaimExpired &&
    (receiptStatus === "failed" || receiptReason !== null || (receiptCode !== null && !receiptOkCode));

  const openAdd = () => {
    const first = availableDestinations[0];
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (!listLive || !data || !first || busy || loading || unresolvedTest) return;
    setEditor({ id: first.id, enabled: true, events: [], existing: false, baseVersion: data.version });
    setTest(null);
    setNotice(null);
  };

  const saveEditor = async () => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (!listLive || !editor || !data || !canSaveEditor) return;
    const outcome = await mutate(
      "save",
      "webhook.save",
      { id: editor.id, version: data.version, enabled: editor.enabled, events: editorAllowed },
      "saved",
    );
    if (outcome.ok) setEditor(null);
  };

  const toggleEndpoint = async (endpoint: Endpoint) => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (!listLive || !data || busy || loading) return;
    if (endpoint.requiresSave || missingDestinationIds.has(endpoint.id)) return;
    const events = availableEvents.filter((event) => endpoint.events.includes(event));
    await mutate(
      "toggle",
      "webhook.save",
      { id: endpoint.id, version: data.version, enabled: !endpoint.enabled, events },
      "toggled",
    );
  };

  const deleteEndpoint = async (endpoint: Endpoint) => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (!listLive || !data || busy || loading) return;
    const outcome = await mutate(
      "delete",
      "webhook.delete",
      { id: endpoint.id, version: data.version },
      "deleted",
    );
    if (outcome.ok) {
      if (editor?.existing && editor.id === endpoint.id) setEditor(null);
      if (test?.id === endpoint.id) setTest(null);
    }
  };

  const openTest = () => {
    const first = testable[0];
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (!listLive || !data || !first || busy || loading) return;
    if (unresolvedTest) return;
    const firstEvent = availableEvents.find((event) => first.events.includes(event)) ?? "";
    setTest({
      id: first.id,
      event: firstEvent,
      confirmed: false,
      baseVersion: data.version,
      requestId: null,
      unknown: false,
    });
    setEditor(null);
    setNotice(null);
  };

  const queueTest = async () => {
    if (api !== scopeApi || apiRef.current !== scopeApi) return;
    if (!listLive || !data || !selectedTest || !test || test.requestId === null || !canQueueTest) return;
    const requestId = test.requestId;
    const draft: TestDraft = {
      ...test,
      id: selectedTest.id,
      event: testEvent,
      confirmed: true,
      baseVersion: data.version,
      requestId,
      unknown: false,
    };
    setTestResult(null);
    const outcome = await mutate(
      "test",
      "webhook.test",
      {
        id: selectedTest.id,
        version: data.version,
        event: testEvent,
        confirmed: true,
        requestId,
      },
      "testQueued",
      { draft, endpointId: selectedTest.id, event: testEvent },
    );
    if (outcome.ok) setTest(null);
  };

  const addDisabled =
    !listLive ||
    !data ||
    loading ||
    busy !== null ||
    availableDestinations.length === 0 ||
    unresolvedTest;
  const addTitle = !listLive
    ? copy.listUnavailableHint
    : data && availableDestinations.length === 0
      ? destinations.length === 0
        ? copy.addUnavailableNoDestination
        : copy.addUnavailableAllUsed
      : undefined;

  return (
    <section className="webhooks" aria-labelledby="webhooks-title">
      <header className="webhooks__head">
        <div className="webhooks__intro">
          <h2 id="webhooks-title">{copy.title}</h2>
          <p className="webhooks__subtitle">{copy.subtitle}</p>
        </div>
        <div className="webhooks__actions">
          <span className="webhooks__count" aria-live="polite">
            {data ? copy.count(enabledCount, endpoints.length) : loading ? "…" : null}
          </span>
          <button type="button" className="webhooks__btn" onClick={() => void refresh()} disabled={loading || busy !== null}>
            {loading ? copy.loading : copy.refresh}
          </button>
          <button
            type="button"
            className="webhooks__btn"
            onClick={openTest}
            disabled={!listLive || loading || busy !== null || testable.length === 0}
            title={testDisabledHint}
          >
            {copy.test}
          </button>
          <button
            type="button"
            className="webhooks__btn webhooks__btn--primary"
            onClick={openAdd}
            disabled={addDisabled}
            title={addTitle}
          >
            {copy.add}
          </button>
        </div>
      </header>

      {problem && (
        <div className="webhooks__problem" role="alert">
          <span>{copy.problems[problem]}</span>
          {problem === "freshMfa" && <a href="/auth/fresh">{copy.freshMfaAction}</a>}
        </div>
      )}
      {!listLive && !loading && (
        <p className="webhooks__hint" role="status">
          {copy.listUnavailableHint}
        </p>
      )}
      {notice && (
        <p className="webhooks__notice" role="status">
          {copy.notices[notice]}
        </p>
      )}
      {testResult && listLive && data && (
        <div className="webhooks__receiptResult" role="status">
          <strong>{copy.testReceiptTitle}</strong>
          <span className="webhooks__receipt">
            <span className="webhooks__receiptLabel">{copy.receiptId}</span>
            <code className="webhooks__code webhooks__receiptId" aria-label={testResult.receiptId}>{testResult.receiptId}</code>
          </span>
          <span className="webhooks__meta">
            {copy.destinationId} <code className="webhooks__code">{testResult.endpointId}</code> ·{" "}
            {eventLabel(testResult.event, copy)}
          </span>
          {receiptStatus !== null && (
            <span className="webhooks__receiptOutcome">
              <span
                className={`webhooks__badge webhooks__badge--${receiptClaimExpired ? "unknown" : receiptStatus}`}
              >
                {receiptClaimExpired ? copy.statusUnknown : copy.status[receiptStatus]}
              </span>
              {receiptClaimExpired ? (
                <span className="webhooks__meta">{copy.claimExpiredUnknown}</span>
              ) : (
                <>
                  {receiptCode !== null && (
                    <span className={receiptOkCode ? "webhooks__http webhooks__http--success" : "webhooks__http"}>
                      HTTP {receiptCode}
                    </span>
                  )}
                  {receiptFailed && (
                    <span className="webhooks__meta">
                      {failureText(receiptCode, receiptReason, copy)}
                    </span>
                  )}
                </>
              )}
            </span>
          )}
          <span className="webhooks__meta">{copy.testReceiptHint}</span>
        </div>
      )}
      {data && testable.length === 0 && (
        <p className="webhooks__hint">
          {blockedTestable
            ? copy.testSaveRequired
            : missingActive
              ? copy.missingDestinationHint
              : copy.testUnsupported}
        </p>
      )}

      {editor && (
        <section className="webhooks__panel" aria-label={editor.existing ? copy.editorEditTitle : copy.editorAddTitle}>
          <h3>{editor.existing ? copy.editorEditTitle : copy.editorAddTitle}</h3>
          {editor.existing ? (
            <div className="webhooks__preview">
              <span>{copy.endpointPreview}</span>
              <strong>{editorLabel}</strong>
              <code className="webhooks__code">{editorMasked}</code>
              <code className="webhooks__code" title={copy.destinationId}>
                {editor.id}
              </code>
            </div>
          ) : (
            <label className="webhooks__field">
              {copy.destination}
              <select
                value={editor.id}
                onChange={(event) => {
                  const id = event.target.value;
                  setEditor((current) => (current ? { ...current, id } : current));
                }}
                disabled={!listLive || busy !== null}
              >
                {availableDestinations.map((destination) => (
                  <option key={destination.id} value={destination.id}>
                    {destination.label} · {destination.masked} · {destination.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!editor.existing && (
            <div className="webhooks__preview">
              <span>{copy.endpointPreview}</span>
              <strong>{editorLabel}</strong>
              <code className="webhooks__code">{editorMasked}</code>
              <code className="webhooks__code" title={copy.destinationId}>
                {editor.id}
              </code>
            </div>
          )}
          {editorDestinationBlocked && <p className="webhooks__hint">{copy.destinationSaveRequired}</p>}
          <label className="webhooks__check">
            <input
              type="checkbox"
              checked={editor.enabled}
              onChange={(event) => setEditor({ ...editor, enabled: event.target.checked })}
              disabled={!listLive || busy !== null}
            />
            {copy.enabled}
          </label>
          <fieldset className="webhooks__fieldset">
            <legend>{copy.subscribedEvents}</legend>
            {availableEvents.length === 0 ? (
              <p className="webhooks__hint">{copy.noEventsAvailable}</p>
            ) : (
              <div className="webhooks__checks">
                {availableEvents.map((event) => (
                  <label key={event} className="webhooks__check">
                    <input
                      type="checkbox"
                      checked={editor.events.includes(event)}
                      onChange={(change) => {
                        const next = change.target.checked
                          ? [...editor.events, event]
                          : editor.events.filter((item) => item !== event);
                        setEditor({
                          ...editor,
                          events: availableEvents.filter((item) => next.includes(item)),
                        });
                      }}
                      disabled={!listLive || busy !== null}
                    />
                    <span title={event}>{eventLabel(event, copy)}</span>
                    <code className="webhooks__code" title={event}>
                      {event}
                    </code>
                  </label>
                ))}
              </div>
            )}
            {availableEvents.length > 0 && editorAllowed.length === 0 && (
              <p className="webhooks__hint">{copy.selectEventHint}</p>
            )}
          </fieldset>
          <div className="webhooks__panelActions">
            <button
              type="button"
              className="webhooks__btn"
              onClick={() => setEditor(null)}
              disabled={!listLive || busy !== null}
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              className="webhooks__btn webhooks__btn--primary"
              onClick={() => void saveEditor()}
              disabled={!canSaveEditor}
            >
              {busy === "save" ? copy.saving : copy.save}
            </button>
          </div>
        </section>
      )}

      {test && (
        <section className="webhooks__panel" aria-label={copy.testTitle}>
          <h3>{copy.testTitle}</h3>
          <p className="webhooks__hint">{copy.testHint}</p>
          {listLive && !loading && (
            <>
              <div className="webhooks__grid2">
            <label className="webhooks__field">
              {copy.testEndpoint}
              <select
                value={selectedTest?.id ?? ""}
                onChange={(event) => {
                  const next = testable.find((endpoint) => endpoint.id === event.target.value);
                  if (!next) return;
                  if (unresolvedTest && next.id === test.id) return;
                  const firstEvent = availableEvents.find((item) => next.events.includes(item)) ?? "";
                  setTest({
                    id: next.id,
                    event: firstEvent,
                    confirmed: false,
                    baseVersion: data ? data.version : test.baseVersion,
                    requestId: null,
                    unknown: false,
                  });
                }}
                disabled={!listLive || busy !== null || testable.length === 0}
              >
                {selectedTest ? null : <option value="">{copy.noActiveDestination}</option>}
                {testable.map((endpoint) => (
                  <option key={endpoint.id} value={endpoint.id}>
                    {endpoint.label} · {endpoint.masked} · {endpoint.id}
                  </option>
                ))}
              </select>
            </label>
            <label className="webhooks__field">
              {copy.testEvent}
              <select
                value={testEvent}
                onChange={(event) => {
                  const nextEvent = event.target.value;
                  if (unresolvedTest && nextEvent === test.event) return;
                  setTest({
                    ...test,
                    event: nextEvent,
                    confirmed: false,
                    requestId: null,
                    unknown: false,
                  });
                }}
                disabled={!listLive || busy !== null || testEvents.length === 0}
              >
                {testEvent === "" && (
                  <option value="">{testEvents.length === 0 ? copy.noEvents : copy.chooseEvent}</option>
                )}
                {testEvents.map((event) => (
                  <option key={event} value={event} title={event}>
                    {eventLabel(event, copy)} · {event}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {selectedTest && testEvent !== "" ? (
            <div className="webhooks__alert" role="note">
              <strong>{copy.testTitle}</strong>
              {copy.testPreview(
                selectedTest.label,
                selectedTest.masked,
                selectedTest.id,
                eventLabel(testEvent, copy),
              )}
              <dl className="webhooks__payloadPreview" aria-label={copy.testTitle}>
                <div>
                  <dt>
                    <code className="webhooks__code">id</code> {copy.previewFields.id}
                  </dt>
                  <dd>
                    <code className="webhooks__code">&lt;id&gt;</code>
                  </dd>
                </div>
                <div>
                  <dt>
                    <code className="webhooks__code">event</code> {copy.previewFields.event}
                  </dt>
                  <dd>
                    <code className="webhooks__code" title={testEvent}>
                      {testEvent}
                    </code>
                  </dd>
                </div>
                <div>
                  <dt>
                    <code className="webhooks__code">auditId</code> {copy.previewFields.auditId}
                  </dt>
                  <dd>
                    <code className="webhooks__code">&lt;auditId&gt;</code>
                  </dd>
                </div>
                <div>
                  <dt>
                    <code className="webhooks__code">at</code> {copy.previewFields.at}
                  </dt>
                  <dd>
                    <code className="webhooks__code">&lt;at&gt;</code>
                  </dd>
                </div>
              </dl>
            </div>
          ) : (
            <p className="webhooks__hint">{selectedTest ? copy.chooseEvent : copy.noActiveDestination}</p>
          )}
            </>
          )}
          {test.unknown && (
            <p className="webhooks__unknown" role="status">
              <strong>{copy.testUnknownTitle}</strong> {copy.testUnknown}
            </p>
          )}
          {listLive && !loading && (
            <>
          <label className="webhooks__check">
            <input
              type="checkbox"
              checked={test.confirmed}
              aria-label={
                selectedTest
                  ? `${copy.testConfirm} ${selectedTest.label} (${selectedTest.id})`
                  : copy.testConfirm
              }
              onChange={(event) => {
                const checked = event.target.checked;
                setTest({
                  ...test,
                  confirmed: checked,
                  requestId: checked ? (test.requestId ?? crypto.randomUUID()) : test.requestId,
                });
              }}
              disabled={!listLive || busy !== null || !selectedTest || testEvent === ""}
            />
            {copy.testConfirm}
          </label>
          <div className="webhooks__panelActions">
            <button
              type="button"
              className="webhooks__btn"
              onClick={() => setTest(null)}
              disabled={!listLive || busy !== null}
            >
              {copy.cancel}
            </button>
            <button
              type="button"
              className="webhooks__btn webhooks__btn--primary"
              onClick={() => void queueTest()}
              disabled={!canQueueTest}
            >
              {busy === "test" ? copy.testQueueing : copy.testQueue}
            </button>
          </div>
            </>
          )}
        </section>
      )}

      {!data && loading && <p className="webhooks__empty">{copy.loading}</p>}
      {data && endpoints.length === 0 && (
        <div className="webhooks__empty">
          <strong>{destinations.length === 0 ? copy.emptyNoDestinationsTitle : copy.emptyNoEndpointsTitle}</strong>
          <p>{destinations.length === 0 ? copy.emptyNoDestinations : copy.emptyNoEndpoints}</p>
        </div>
      )}
      {endpoints.length > 0 && (
        <ul className="webhooks__list">
          {endpoints.map((endpoint) => {
            const missingDestination = missingDestinationIds.has(endpoint.id);
            const requiresSave = endpoint.requiresSave;
            const toggleBlocked = missingDestination || requiresSave;
            return (
              <li key={endpoint.id} className="webhooks__row">
                <div className="webhooks__rowMain">
                  <div className="webhooks__identity">
                    <span className="webhooks__label">{endpoint.label}</span>
                    <code className="webhooks__masked">{endpoint.masked}</code>
                    <span className="webhooks__meta">
                      {copy.destinationId} <code className="webhooks__code">{endpoint.id}</code>
                    </span>
                  </div>
                  <div className="webhooks__rowSide">
                    <button
                      type="button"
                      role="switch"
                      aria-checked={endpoint.enabled}
                      aria-label={`${endpoint.enabled ? copy.toggleOff : copy.toggleOn} ${endpoint.label} (${endpoint.id})`}
                      className="webhooks__switch"
                      onClick={() => void toggleEndpoint(endpoint)}
                      disabled={!listLive || busy !== null || loading || toggleBlocked}
                      title={
                        !listLive
                          ? copy.listUnavailableHint
                          : missingDestination
                            ? copy.missingDestinationDeleteOnly
                            : requiresSave
                              ? copy.toggleBlockedSave
                              : undefined
                      }
                    >
                      <span className="webhooks__switchTrack" aria-hidden="true">
                        <span className="webhooks__switchThumb" />
                      </span>
                      {endpoint.enabled ? copy.enabled : copy.disabled}
                    </button>
                    <button
                      type="button"
                      className="webhooks__btn"
                      onClick={() => {
                        if (api !== scopeApi || apiRef.current !== scopeApi) return;
                        if (!listLive || !data || unresolvedTest) return;
                        setEditor({
                          id: endpoint.id,
                          enabled: endpoint.enabled,
                          events: availableEvents.filter((event) => endpoint.events.includes(event)),
                          existing: true,
                          baseVersion: data.version,
                        });
                        setTest(null);
                        setNotice(null);
                      }}
                      disabled={!listLive || busy !== null || loading || missingDestination || unresolvedTest}
                      aria-label={`${copy.edit} ${endpoint.label} (${endpoint.id})`}
                      title={
                        !listLive
                          ? copy.listUnavailableHint
                          : missingDestination
                            ? copy.missingDestinationDeleteOnly
                            : `${copy.edit} ${endpoint.label} (${endpoint.id})`
                      }
                    >
                      {copy.edit}
                    </button>
                    <button
                      type="button"
                      className="webhooks__btn webhooks__btn--danger"
                      onClick={() => void deleteEndpoint(endpoint)}
                      disabled={!listLive || busy !== null || loading}
                      aria-label={`${copy.delete} ${endpoint.label} (${endpoint.id})`}
                      title={
                        !listLive
                          ? copy.listUnavailableHint
                          : `${copy.delete} ${endpoint.label} (${endpoint.id})`
                      }
                    >
                      {copy.delete}
                    </button>
                  </div>
                </div>
                <div className="webhooks__events">
                  {endpoint.events.length === 0 ? (
                    <span className="webhooks__meta">{copy.noEvents}</span>
                  ) : (
                    <ul className="webhooks__chips" aria-label={copy.events}>
                      {endpoint.events.map((event) => (
                        <li key={event} className="webhooks__chip" title={event}>
                          <span>{eventLabel(event, copy)}</span>
                          <code className="webhooks__code" title={event}>
                            {event}
                          </code>
                        </li>
                      ))}
                    </ul>
                  )}
                  <span className="webhooks__meta">
                    {copy.updated} {formatTime(endpoint.updatedAt, ko)}
                  </span>
                  {(missingDestination || requiresSave) && (
                    <span className="webhooks__meta">
                      {missingDestination ? copy.missingDestinationHint : copy.endpointSaveRequired}
                    </span>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {data && (
        <section className="webhooks__deliverySection" aria-labelledby="webhooks-deliveries-title">
          <div className="webhooks__sectionHead">
            <h3 id="webhooks-deliveries-title">{copy.deliveriesTitle}</h3>
          </div>
          {deliveries.length === 0 ? (
            <p className="webhooks__hint">{copy.deliveriesEmpty}</p>
          ) : (
            <ul className="webhooks__deliveries">
              {deliveries.map((delivery) => {
                const endpoint = endpoints.find((item) => item.id === delivery.endpoint);
                const isTest = delivery.test || receiptIds.includes(delivery.id);
                const isReceipt = isTest || testResult?.receiptId === delivery.id;
                const label = eventLabel(delivery.event, copy);
                const okCode = delivery.code !== null && delivery.code >= 200 && delivery.code < 300;
                const claimExpired = isExpiredClaim(delivery.reason);
                const failed =
                  !claimExpired &&
                  (delivery.status === "failed" ||
                    delivery.reason !== null ||
                    (delivery.code !== null && !okCode));
                const hasOutcome =
                  claimExpired || failed || delivery.code !== null || delivery.reason !== null;
                const showEndpointIdentity = Boolean(endpoint) && !delivery.destinationChanged;
                return (
                  <li key={delivery.id} className="webhooks__delivery">
                    <div className="webhooks__deliveryMain">
                      <span
                        className={`webhooks__badge webhooks__badge--${claimExpired ? "unknown" : delivery.status}`}
                      >
                        {claimExpired ? copy.statusUnknown : copy.status[delivery.status]}
                      </span>
                      {isTest && <span className="webhooks__badge webhooks__badge--test">{copy.testBadge}</span>}
                      <span className="webhooks__eventLabel" title={delivery.event}>
                        {label}
                      </span>
                      {label !== delivery.event && (
                        <code className="webhooks__code" title={delivery.event}>
                          {delivery.event}
                        </code>
                      )}
                      {showEndpointIdentity && endpoint ? (
                        <span className="webhooks__meta">
                          {endpoint.label} · {endpoint.masked}
                        </span>
                      ) : (
                        <code
                          className="webhooks__code"
                          title={delivery.destinationChanged ? copy.destinationChangedHint : copy.unknownEndpoint}
                        >
                          {delivery.endpoint}
                        </code>
                      )}
                      <span className="webhooks__meta">{formatTime(delivery.at, ko)}</span>
                      <span className="webhooks__receipt webhooks__receipt--history">
                        <span className="webhooks__receiptLabel">
                          {isReceipt ? copy.receiptId : copy.previewFields.id}
                        </span>
                        <code className="webhooks__code webhooks__receiptId" aria-label={delivery.id}>{delivery.id}</code>
                      </span>
                    </div>
                    {hasOutcome && (
                      claimExpired ? (
                        <p className="webhooks__outcome">
                          <span title={delivery.reason ?? undefined}>{copy.claimExpiredUnknown}</span>
                          {delivery.reason !== null && delivery.reason !== "" && (
                            <>
                              {" "}
                              <code className="webhooks__code" title={delivery.reason}>
                                {delivery.reason}
                              </code>
                            </>
                          )}
                        </p>
                      ) : (
                        <p className={failed ? "webhooks__failure" : "webhooks__outcome"}>
                          {delivery.code !== null && (
                            <span className={okCode ? "webhooks__http webhooks__http--success" : "webhooks__http"}>
                              HTTP {delivery.code}
                            </span>
                          )}
                          {delivery.code !== null && (failed || delivery.reason !== null) && " · "}
                          {failed && (
                            <span title={delivery.reason ?? undefined}>
                              {failureText(delivery.code, delivery.reason, copy)}
                            </span>
                          )}
                          {failed && delivery.reason !== null && delivery.reason !== "" && (
                            <>
                              {" "}
                              <code className="webhooks__code" title={delivery.reason}>
                                {delivery.reason}
                              </code>
                            </>
                          )}
                        </p>
                      )
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}
