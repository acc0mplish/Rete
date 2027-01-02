import { useEffect, useId, useRef, useState } from "react";
import { IconInfo, IconMonitor, IconRefresh, IconTerminal, IconWarn } from "../../Icons.tsx";
import type { DeviceRow, ManagementSession } from "../contracts.ts";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./connectionPanel.css";

export type ConnectionPanelProps = {
  readonly session: ManagementSession;
  readonly row: Pick<DeviceRow, "id">;
  readonly ko: boolean;
  readonly admin: boolean;
  readonly terminalOnly?: boolean;
  readonly expectedGeneration?: number;
  readonly onPermissionDenied?: () => void;
};

type ConnectionState = "pending" | "approved" | "rejected" | "cancelled" | "expired" | "released" | "revoked" | "closed";
type ConsentState = "pending" | "allowed" | "denied" | "revoked";
type ApprovalState = "pending" | "approved" | "rejected";
type ConnectionMode = "desktop" | "terminal";
type ConnectionClient = "app" | "web";

type Connection = {
  readonly requestId: string;
  readonly id: string;
  readonly generation: number;
  readonly mode: ConnectionMode;
  readonly client: ConnectionClient;
  readonly state: ConnectionState;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly reason: string | null;
  readonly consent: ConsentState | null;
  readonly approval: ApprovalState | null;
  // null means the legacy payload omitted the field; status reconciliation
  // requires an explicit boolean rather than treating missing as false.
  readonly opened: boolean | null;
};

type LaunchDevice = {
  readonly id: string;
  readonly name: string;
  readonly site: string;
  readonly group: string | null;
  readonly generation: number;
  readonly desktop: boolean;
  readonly terminal: boolean;
  readonly requireOtp: boolean;
  readonly auth: "verified" | null;
  readonly route: "direct" | "relay" | null;
};

type ConnectionList = {
  readonly items: readonly LaunchDevice[];
  readonly destinations: { readonly app?: string; readonly web?: string };
};

type ListMode = "loading" | "ready" | "unsupported";
type TargetKey = "app" | "web" | "cli";
type TargetSpec = {
  readonly key: TargetKey;
  readonly mode: ConnectionMode;
  readonly client: ConnectionClient;
  readonly destination: "app" | "web";
  readonly label: readonly [string, string];
};
type ConfirmTarget = { readonly spec: TargetSpec; readonly device: LaunchDevice; readonly attemptId: string };
type UnresolvedAttempt = {
  readonly target: ConfirmTarget;
  readonly rowId: string;
  readonly scopeRevision: string;
};
type Busy = "list" | "revalidate" | "request" | "status" | "cancel" | "open" | "release" | null;
type HandoffNote = "opened" | "blocked" | "consumed" | "failed" | null;

const CONNECTION_STATES: readonly ConnectionState[] = [
  "pending", "approved", "rejected", "cancelled", "expired", "released", "revoked", "closed",
];
const TERMINAL_STATES: readonly ConnectionState[] = [
  "rejected", "cancelled", "expired", "released", "revoked", "closed",
];

function isTerminalState(state: ConnectionState): boolean {
  return TERMINAL_STATES.includes(state);
}

function isDevicePolicyConflict(error: unknown): boolean {
  let status = 0;
  let code = "";
  if (error instanceof ConsoleError) {
    status = error.status;
    code = error.code;
  } else if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    status = error.status;
    code = error.code;
  } else {
    return false;
  }
  return status === 409 && code.toLowerCase().includes("permission-required");
}

function isAuthError(error: unknown): boolean {
  let status = 0;
  let code = "";
  if (error instanceof ConsoleError) {
    status = error.status;
    code = error.code;
  } else if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    status = error.status;
    code = error.code;
  } else {
    return false;
  }
  if (status === 401 || status === 403) return true;
  // A 409 permission-required error is a device policy conflict for this launch,
  // not a loss of the caller's session or scope across sibling panes.
  if (isDevicePolicyConflict(error)) return false;
  const lower = code.toLowerCase();
  return lower.includes("scope") || lower.includes("unauthorized") || lower.includes("forbidden") ||
    lower.includes("permission");
}

function isConflictError(error: unknown): boolean {
  if (isDevicePolicyConflict(error)) return false;
  if (error instanceof ConsoleError) return error.status === 409 || error.status === 410;
  return isRecord(error) && typeof error.status === "number" && (error.status === 409 || error.status === 410);
}

function isNetworkFailure(error: unknown): boolean {
  if (error instanceof ConsoleError) return error.status === 0 || error.code === "network";
  if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    return error.status === 0 || error.code === "network";
  }
  return error instanceof TypeError;
}

function isIndeterminateLaunchFailure(error: unknown): boolean {
  if (isNetworkFailure(error)) return true;
  // A successful (or ambiguous 5xx) send whose response was lost, malformed, or
  // non-200 cannot prove the server declined the attempt, so keep the attempt id.
  // Auth failures and definite 4xx declines are handled before this check.
  const ambiguousCode = (code: string): boolean =>
    code === "invalid-response" || code === "malformed-response" ||
    code === "unexpected-status" || code === "network-error";
  if (error instanceof ConsoleError) {
    if (ambiguousCode(error.code)) return true;
    if (error.status === 0) return true;
    return error.status >= 500 && error.status <= 599;
  }
  if (isRecord(error)) {
    if (typeof error.code === "string" && ambiguousCode(error.code)) return true;
    if (typeof error.status === "number") {
      return error.status === 0 || (error.status >= 500 && error.status <= 599);
    }
    return true;
  }
  return true;
}

function sameAttemptTarget(
  attempt: UnresolvedAttempt,
  spec: TargetSpec,
  device: LaunchDevice,
  rowId: string,
  scopeRevision: string,
): boolean {
  return attempt.rowId === rowId && attempt.scopeRevision === scopeRevision &&
    attempt.target.spec.key === spec.key &&
    attempt.target.spec.mode === spec.mode &&
    attempt.target.spec.client === spec.client &&
    attempt.target.device.id === device.id &&
    attempt.target.device.generation === device.generation;
}

function attemptStorageKey(
  rowId: string,
  scopeRevision: string,
  spec: TargetSpec,
  device: LaunchDevice,
): string {
  return [rowId, scopeRevision, device.id, device.generation, spec.key, spec.mode, spec.client].join("\u0000");
}

const TARGETS: readonly TargetSpec[] = [
  { key: "app", mode: "desktop", client: "app", destination: "app", label: ["App desktop", "앱 데스크톱"] },
  { key: "web", mode: "desktop", client: "web", destination: "web", label: ["Web desktop", "웹 데스크톱"] },
  { key: "cli", mode: "terminal", client: "web", destination: "web", label: ["CLI", "CLI"] },
];

function text(ko: boolean, en: string, kr: string): string {
  return ko ? kr : en;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLaunchDevice(value: unknown): value is LaunchDevice {
  if (!isRecord(value)) return false;
  return typeof value.id === "string" && value.id.length > 0 &&
    typeof value.name === "string" &&
    typeof value.site === "string" &&
    (value.group === null || typeof value.group === "string") &&
    typeof value.generation === "number" && Number.isSafeInteger(value.generation) && value.generation >= 1 &&
    typeof value.desktop === "boolean" &&
    typeof value.terminal === "boolean" &&
    typeof value.requireOtp === "boolean" &&
    (value.auth === null || value.auth === "verified") &&
    (value.route === null || value.route === "direct" || value.route === "relay");
}

function parseDestinations(value: unknown): ConnectionList["destinations"] | null {
  if (value === undefined || value === null) return {};
  if (!isRecord(value)) return null;
  const result: { app?: string; web?: string } = {};
  for (const key of ["app", "web"] as const) {
    const raw = value[key];
    if (raw === undefined || raw === null) continue;
    if (typeof raw !== "string" || raw.length === 0) return null;
    result[key] = raw;
  }
  return result;
}

function parseList(value: unknown): ConnectionList | null {
  if (!isRecord(value) || !Array.isArray(value.items)) return null;
  const items: LaunchDevice[] = [];
  for (const entry of value.items) {
    if (!isLaunchDevice(entry)) return null;
    items.push(entry);
  }
  const destinations = parseDestinations(value.destinations);
  if (destinations === null) return null;
  return { items, destinations };
}

function parseConnection(value: unknown): Connection | null {
  if (!isRecord(value)) return null;
  const requestId = value.requestId;
  const id = value.id;
  const generation = value.generation;
  const mode = value.mode;
  const client = value.client;
  const state = value.state;
  const issuedAt = value.issuedAt;
  const expiresAt = value.expiresAt;
  const reason = value.reason;
  const consent = value.consent;
  const approval = value.approval;
  const opened = value.opened;
  if (typeof requestId !== "string" || requestId.length === 0) return null;
  if (typeof id !== "string" || id.length === 0) return null;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null;
  if (mode !== "desktop" && mode !== "terminal") return null;
  if (client !== "app" && client !== "web") return null;
  if (typeof state !== "string" || !(CONNECTION_STATES as readonly string[]).includes(state)) return null;
  if (typeof issuedAt !== "number" || !Number.isFinite(issuedAt)) return null;
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  if (reason !== null && typeof reason !== "string") return null;
  let parsedConsent: ConsentState | null = null;
  if (consent !== undefined && consent !== null) {
    if (consent !== "pending" && consent !== "allowed" && consent !== "denied" && consent !== "revoked") return null;
    parsedConsent = consent as ConsentState;
  }
  let parsedApproval: ApprovalState | null = null;
  if (approval !== undefined && approval !== null) {
    if (approval !== "pending" && approval !== "approved" && approval !== "rejected") return null;
    parsedApproval = approval as ApprovalState;
  }
  let parsedOpened: boolean | null = null;
  if (opened !== undefined && opened !== null) {
    if (typeof opened !== "boolean") return null;
    parsedOpened = opened;
  }
  return {
    requestId, id, generation, mode, client, state: state as ConnectionState, issuedAt, expiresAt, reason,
    consent: parsedConsent, approval: parsedApproval, opened: parsedOpened,
  };
}

function parseOpen(value: unknown): { readonly request: Connection; readonly origin: string } | null {
  if (!isRecord(value)) return null;
  const request = parseConnection(value.request);
  if (request === null) return null;
  if (typeof value.origin !== "string" || value.origin.length === 0) return null;
  return { request, origin: value.origin };
}

// Only HTTPS controller URLs are opened; credentials and arbitrary fragments are never
// carried from the server response. The terminal target maps to the console route hash.
function safeOpenUrl(raw: string, mode: ConnectionMode): URL | null {
  if (raw.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username.length > 0 || url.password.length > 0) return null;
  url.hash = mode === "terminal" ? "/console/terminal" : "";
  return url;
}

function unsupportedError(error: unknown): boolean {
  let status = 0;
  let code = "";
  if (error instanceof ConsoleError) {
    status = error.status;
    code = error.code;
  } else if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    status = error.status;
    code = error.code;
  }
  if (status === 404 || status === 405 || status === 501) return true;
  const lower = code.toLowerCase();
  return lower.includes("unknown") || lower.includes("unsupported") || lower.includes("not_found") ||
    lower.includes("not-found") || lower.includes("unimplemented");
}

function errorMessage(ko: boolean, status: number, code: string): string {
  if (code === "invalid-response") {
    return text(ko, "The server returned an unexpected launch response.", "서버가 예상하지 못한 실행 응답을 반환했습니다.");
  }
  if (code === "network" || (status === 0 && code !== "unexpected")) {
    return text(ko, "Could not reach the server. Check the connection and try again.", "서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.");
  }
  if (status === 400) return text(ko, "The launch request was rejected because its contents were invalid.", "요청 내용이 올바르지 않아 실행 요청이 거부되었습니다.");
  if (status === 401) return text(ko, "Your session has expired. Sign in again.", "세션이 만료되었습니다. 다시 로그인하세요.");
  if (status === 403) return text(ko, "You do not have permission for this launch, or your access changed.", "이 실행에 필요한 권한이 없거나 접근 권한이 변경되었습니다.");
  if (status === 404) return text(ko, "The device or access request was not found in your current scope.", "현재 범위에서 기기 또는 접근 요청을 찾을 수 없습니다.");
  if (status === 409 && code.toLowerCase().includes("permission-required")) {
    return text(
      ko,
      "This device's policy requires a permission that is not granted for this launch. Ask a device administrator to update the device policy, then refresh the status or try again.",
      "이 기기의 정책에 이 실행에 필요한 권한이 허용되지 않았습니다. 기기 관리자에게 정책 업데이트를 요청한 뒤 상태를 새로 고치거나 다시 시도하세요.",
    );
  }
  if (status === 409 || status === 410) {
    return text(
      ko,
      "The device, consent, or policy state changed. Refresh the status before trying again.",
      "기기, 동의 또는 정책 상태가 바뀌었습니다. 상태를 새로 고친 뒤 다시 시도하세요.",
    );
  }
  if (status === 503) return text(ko, "The launch service is temporarily unavailable.", "실행 서비스를 일시적으로 사용할 수 없습니다.");
  return status > 0
    ? text(ko, `Request failed (${status}: ${code}).`, `요청에 실패했습니다 (${status}: ${code}).`)
    : text(ko, "The request failed. Try again.", "요청에 실패했습니다. 다시 시도하세요.");
}

function describeError(error: unknown, ko: boolean): string {
  let status = 0;
  let code = "network";
  if (error instanceof ConsoleError) {
    status = error.status;
    code = error.code;
  } else if (isRecord(error) && typeof error.status === "number" && typeof error.code === "string") {
    status = error.status;
    code = error.code;
  } else if (error instanceof Error && error.name !== "TypeError") {
    code = "unexpected";
  }
  return errorMessage(ko, status, code);
}

function formatTimestamp(value: number, ko: boolean): string {
  if (!Number.isFinite(value)) return "—";
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).format(new Date(value));
  } catch {
    return String(value);
  }
}

function deviceMatch(
  list: ConnectionList,
  rowId: string,
  rowGeneration: number | null,
): { readonly device: LaunchDevice | null; readonly issue: "none" | "mismatch" | "ambiguous" | null } {
  const byId = list.items.filter(item => item.id === rowId);
  if (byId.length === 0) return { device: null, issue: "none" };
  if (rowGeneration !== null) {
    const exact = byId.filter(item => item.generation === rowGeneration);
    if (exact.length > 0) return { device: exact[0], issue: null };
    return { device: null, issue: "mismatch" };
  }
  if (byId.length === 1) return { device: byId[0], issue: null };
  return { device: null, issue: "ambiguous" };
}

function targetReason(
  spec: TargetSpec,
  list: ConnectionList | null,
  listMode: ListMode,
  rowId: string,
  rowGeneration: number | null,
  canTerminal: boolean,
  ko: boolean,
): string | null {
  if (listMode === "loading") {
    return text(ko, "Checking launch availability…", "실행 가능 여부를 확인하는 중…");
  }
  if (listMode === "unsupported") {
    return text(ko, "Remote launch is not available on this server.", "이 서버에서는 원격 실행을 사용할 수 없습니다.");
  }
  if (list === null) {
    return text(ko, "Launch availability is not loaded yet.", "실행 가능 여부가 아직 로드되지 않았습니다.");
  }
  if (spec.key === "cli" && !canTerminal) {
    return text(
      ko,
      "The terminal workspace is available to organization administrators.",
      "터미널 작업 공간은 조직 관리자에게 제공됩니다.",
    );
  }
  const match = deviceMatch(list, rowId, rowGeneration);
  if (match.issue === "none") {
    return text(
      ko,
      "This device is not eligible for remote launch in your current scope.",
      "이 기기는 현재 범위에서 원격 실행 대상이 아닙니다.",
    );
  }
  if (match.issue === "mismatch") {
    return text(
      ko,
      "This device's applied version does not match the launch service.",
      "이 기기의 적용 버전이 실행 서비스와 일치하지 않습니다.",
    );
  }
  if (match.issue === "ambiguous" || match.device === null) {
    return text(ko, "The device version could not be confirmed.", "기기 버전을 확인할 수 없습니다.");
  }
  const device = match.device;
  if (device.auth !== "verified") {
    return text(ko, "Device authorization is not verified.", "기기 인증이 확인되지 않았습니다.");
  }
  if (spec.key === "cli") {
    if (!device.terminal) {
      return text(ko, "Terminal access is not available for this device.", "이 기기에서는 터미널 접근을 사용할 수 없습니다.");
    }
  } else if (!device.desktop) {
    return text(
      ko,
      "Desktop controller access is not available for this device.",
      "이 기기에서는 데스크톱 컨트롤러 접근을 사용할 수 없습니다.",
    );
  }
  const destination = list.destinations[spec.destination];
  if (destination === undefined) {
    return spec.destination === "app"
      ? text(ko, "The local app controller destination is not configured.", "로컬 앱 컨트롤러 대상이 구성되지 않았습니다.")
      : text(ko, "The local web controller destination is not configured.", "로컬 웹 컨트롤러 대상이 구성되지 않았습니다.");
  }
  if (safeOpenUrl(destination, "desktop") === null) {
    return text(
      ko,
      "The configured controller destination is not a valid HTTPS URL.",
      "구성된 컨트롤러 대상이 올바른 HTTPS URL이 아닙니다.",
    );
  }
  return null;
}

function targetKeyForRequest(request: Connection): TargetKey {
  if (request.mode === "terminal") return "cli";
  return request.client === "app" ? "app" : "web";
}

function requestTargetLabel(request: Connection, ko: boolean): string {
  if (request.mode === "terminal") return "CLI";
  return request.client === "app"
    ? text(ko, "App desktop", "앱 데스크톱")
    : text(ko, "Web desktop", "웹 데스크톱");
}

function routeLabel(route: LaunchDevice["route"], ko: boolean): string {
  if (route === "direct") return text(ko, "Direct", "직접");
  if (route === "relay") return text(ko, "Relay", "릴레이");
  return "—";
}

function waitingLabel(
  consent: ConsentState | null,
  approval: ApprovalState | null,
  ko: boolean,
  approved: boolean,
): string {
  const waitingConsent = consent === "pending" || consent === null;
  const waitingApproval = approval === "pending" || approval === null;
  const waiting = waitingConsent && waitingApproval
    ? text(ko, "waiting for device consent and another administrator", "기기 동의와 다른 관리자 승인 대기 중")
    : waitingConsent
      ? text(ko, "waiting for device consent", "기기 동의 대기 중")
      : waitingApproval
        ? text(ko, "waiting for another administrator", "다른 관리자 확인 대기 중")
        : text(ko, "waiting for approval to be finalized", "승인 확정 대기 중");
  if (approved) return text(ko, `Approved — ${waiting}`, `승인됨 — ${waiting}`);
  return text(ko, waiting.charAt(0).toUpperCase() + waiting.slice(1), waiting);
}

function waitingDescription(
  consent: ConsentState | null,
  approval: ApprovalState | null,
  ko: boolean,
): string {
  const waitingConsent = consent === "pending" || consent === null;
  const waitingApproval = approval === "pending" || approval === null;
  if (waitingConsent && waitingApproval) {
    return text(
      ko,
      "Waiting for device consent and another administrator to approve access. Status is checked automatically; you can cancel before opening the controller.",
      "기기 동의와 다른 관리자의 승인을 기다리는 중입니다. 상태를 자동으로 확인하며 컨트롤러를 열기 전에 취소할 수 있습니다.",
    );
  }
  if (waitingConsent) {
    return text(
      ko,
      "Waiting for the device or user to consent. Status is checked automatically; you can cancel before opening the controller.",
      "기기 또는 사용자의 동의를 기다리는 중입니다. 상태를 자동으로 확인하며 컨트롤러를 열기 전에 취소할 수 있습니다.",
    );
  }
  if (waitingApproval) {
    return text(
      ko,
      "Waiting for another administrator to approve access. Status is checked automatically; you can cancel before opening the controller.",
      "다른 관리자가 접근을 승인하기를 기다리는 중입니다. 상태를 자동으로 확인하며 컨트롤러를 열기 전에 취소할 수 있습니다.",
    );
  }
  return text(
    ko,
    "Waiting for approval to be finalized. Status is checked automatically; you can cancel before opening the controller.",
    "승인이 확정되기를 기다리는 중입니다. 상태를 자동으로 확인하며 컨트롤러를 열기 전에 취소할 수 있습니다.",
  );
}

function isReadyToOpen(request: Connection): boolean {
  return request.state === "approved" && request.consent === "allowed" && request.approval === "approved";
}

function closePopupWindow(popup: Window | null): void {
  try {
    popup?.close();
  } catch {
    // The tab may already be closed.
  }
}

function requestStateLabel(request: Connection, opened: boolean, note: HandoffNote, ko: boolean): string {
  const { state, consent, approval } = request;
  if (state === "cancelled") return text(ko, "Cancelled", "취소됨");
  if (state === "expired") return text(ko, "Expired", "만료됨");
  if (state === "released") return text(ko, "Released", "종료됨");
  if (state === "closed") return text(ko, "Closed", "닫힘");
  if (state === "revoked") {
    if (consent === "revoked") return text(ko, "Withdrawn by device", "기기에서 철회함");
    return text(ko, "Revoked", "철회됨");
  }
  if (state === "rejected") {
    if (consent === "denied") return text(ko, "Denied by device", "기기에서 거부함");
    if (approval === "rejected") return text(ko, "Refused by administrator", "관리자가 거부함");
    return text(ko, "Rejected by device", "기기에서 거부됨");
  }
  if (consent === "denied") return text(ko, "Denied by device", "기기에서 거부함");
  if (consent === "revoked") return text(ko, "Withdrawn by device", "기기에서 철회함");
  if (approval === "rejected") return text(ko, "Refused by administrator", "관리자가 거부함");
  if (opened) {
    if (note === "blocked") return text(ko, "Handoff consumed — new tab blocked", "인계 사용됨 — 새 탭 차단됨");
    if (note === "failed") return text(ko, "Handoff consumed — controller not opened", "인계 사용됨 — 컨트롤러가 열리지 않음");
    if (note === "consumed") return text(ko, "Handoff consumed — navigation unconfirmed", "인계 사용됨 — 이동 확인 안 됨");
    return text(ko, "Handoff consumed", "인계 사용됨");
  }
  if (state === "approved" && isReadyToOpen(request)) {
    return text(ko, "Approved — ready to open", "승인됨 — 열기 준비");
  }
  return waitingLabel(consent, approval, ko, state === "approved");
}

function requestStateDescription(request: Connection, opened: boolean, note: HandoffNote, ko: boolean): string {
  const { state, consent, approval } = request;
  if (state === "cancelled") {
    return text(ko, "This access request was cancelled before opening.", "컨트롤러를 열기 전에 이 접근 요청이 취소되었습니다.");
  }
  if (state === "expired") {
    if (opened) {
      return text(ko, "This handoff expired after it was consumed.", "이 인계는 사용된 뒤 만료되었습니다.");
    }
    if (consent === "allowed" && approval === "approved") {
      return text(
        ko,
        "This approved access request expired before the controller was opened.",
        "승인된 접근 요청이 컨트롤러를 열기 전에 만료되었습니다.",
      );
    }
    return text(
      ko,
      "This access request expired while waiting for device consent or administrator approval.",
      "기기 동의 또는 관리자 승인을 기다리는 동안 이 접근 요청이 만료되었습니다.",
    );
  }
  if (state === "released") {
    if (opened) {
      return text(ko, "This consumed handoff was released.", "이 사용된 인계가 종료되었습니다.");
    }
    return text(ko, "This handoff was released.", "이 인계가 종료되었습니다.");
  }
  if (state === "closed") {
    if (opened) {
      return text(ko, "This consumed handoff was closed.", "이 사용된 인계가 닫혔습니다.");
    }
    return text(ko, "This handoff was closed.", "이 인계가 닫혔습니다.");
  }
  if (state === "revoked") {
    if (consent === "revoked") {
      return text(ko, "The device or user withdrew consent for this handoff.", "기기 또는 사용자가 이 인계의 동의를 철회했습니다.");
    }
    if (opened) {
      return text(ko, "Access for this consumed handoff was revoked.", "이 사용된 인계의 접근이 철회되었습니다.");
    }
    return text(ko, "Access for this handoff was revoked.", "이 인계의 접근이 철회되었습니다.");
  }
  if (state === "rejected") {
    if (consent === "denied") {
      return text(ko, "The device or user denied this access request.", "기기 또는 사용자가 이 접근 요청을 거부했습니다.");
    }
    if (approval === "rejected") {
      return text(ko, "An administrator refused this access request.", "관리자가 이 접근 요청을 거부했습니다.");
    }
    return text(ko, "The device rejected this access request.", "기기가 이 접근 요청을 거부했습니다.");
  }
  if (consent === "denied") {
    return text(ko, "The device or user denied this access request.", "기기 또는 사용자가 이 접근 요청을 거부했습니다.");
  }
  if (consent === "revoked") {
    return text(ko, "The device or user withdrew consent for this handoff.", "기기 또는 사용자가 이 인계의 동의를 철회했습니다.");
  }
  if (approval === "rejected") {
    return text(ko, "An administrator refused this access request.", "관리자가 이 접근 요청을 거부했습니다.");
  }
  if (opened) {
    if (note === "blocked") {
      return text(
        ko,
        "This one-time handoff has been consumed, but the browser blocked the new tab. The controller was not opened and a new request is required.",
        "이 일회용 인계는 사용되었지만 브라우저가 새 탭을 차단했습니다. 컨트롤러가 열리지 않았으므로 새 요청이 필요합니다.",
      );
    }
    if (note === "failed") {
      return text(
        ko,
        "This one-time handoff has been consumed, but the controller could not be opened in the reserved tab. The handoff was released or can be released explicitly; this does not confirm a remote connection or live session.",
        "이 일회용 인계는 사용되었지만 예약한 탭에서 컨트롤러를 열지 못했습니다. 인계는 종료되었거나 직접 종료할 수 있으며, 이는 원격 연결이나 실시간 세션을 확인하지 않습니다.",
      );
    }
    if (note === "consumed") {
      return text(
        ko,
        "This one-time handoff has been consumed, but whether the controller opened could not be confirmed. Do not open it again; release the handoff or refresh the status to reconcile. This does not confirm a remote connection or live session.",
        "이 일회용 인계는 사용되었지만 컨트롤러가 열렸는지 확인할 수 없습니다. 다시 열지 말고 인계를 종료하거나 상태를 새로 고쳐 확인하세요. 이는 원격 연결이나 실시간 세션을 확인하지 않습니다.",
      );
    }
    return text(
      ko,
      "This one-time handoff has been consumed. Navigation to the controller was requested in a new tab; this does not confirm a remote connection or live session.",
      "이 일회용 인계는 사용되었습니다. 새 탭에서 컨트롤러로의 이동을 요청했으며, 이는 원격 연결이나 실시간 세션을 확인하지 않습니다.",
    );
  }
  if (state === "approved") {
    if (isReadyToOpen(request)) {
      return text(
        ko,
        "Device consent is approved and administrator approval is complete. Opening the controller runs a fresh policy check, can be used once, and does not start a remote session.",
        "기기 동의가 승인되었고 관리자 승인이 완료되었습니다. 컨트롤러 열기는 최신 정책을 다시 확인하며 한 번만 사용할 수 있고 원격 세션을 시작하지 않습니다.",
      );
    }
  }
  return waitingDescription(consent, approval, ko);
}

function requestTone(request: Connection, opened: boolean, note: HandoffNote): "ok" | "pending" | "info" | "bad" | "idle" {
  const { state, consent, approval } = request;
  if (state === "cancelled") return "idle";
  if (state === "released") return "idle";
  if (state === "closed") return "idle";
  if (state === "rejected" || state === "revoked" || state === "expired") return "bad";
  if (opened) {
    if (note === "blocked" || note === "failed") return "bad";
    if (note === "consumed") return "info";
    return "ok";
  }
  if (state === "pending") {
    if (consent === "denied" || consent === "revoked" || approval === "rejected") return "bad";
    return "pending";
  }
  if (consent === "denied" || consent === "revoked" || approval === "rejected") return "bad";
  return isReadyToOpen(request) ? "info" : "pending";
}

export function ConnectionPanel({
  session, row, ko, admin, terminalOnly = false, expectedGeneration, onPermissionDenied,
}: ConnectionPanelProps) {
  const api = useConsoleApi();
  const titleId = useId();
  const hintId = useId();
  const reasonBaseId = useId();
  const rowId = row.id;
  const scopeRevision = session.scopeRevision;
  const canTerminal = admin && session.principal.role === "admin" && session.permissions.organization;
  const rowRecord = row as unknown as Record<string, unknown>;
  const rowGeneration = typeof expectedGeneration === "number" && Number.isSafeInteger(expectedGeneration) &&
    expectedGeneration >= 1
    ? expectedGeneration
    : typeof rowRecord.generation === "number" && Number.isSafeInteger(rowRecord.generation)
      ? rowRecord.generation
      : null;

  const [list, setList] = useState<ConnectionList | null>(null);
  const [listMode, setListMode] = useState<ListMode>("loading");
  const [request, setRequest] = useState<Connection | null>(null);
  const [opened, setOpened] = useState(false);
  const [handoffNote, setHandoffNote] = useState<HandoffNote>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [openUncertainId, setOpenUncertainId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);
  const [unresolvedAttempt, setUnresolvedAttemptState] = useState<UnresolvedAttempt | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [pollEpoch, setPollEpoch] = useState(0);

  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const requestRef = useRef<Connection | null>(null);
  const openedRef = useRef(false);
  const busyRef = useRef<Busy>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const unresolvedRef = useRef<UnresolvedAttempt | null>(null);
  const attemptIdsRef = useRef<Map<string, string>>(new Map());
  const pollTimerRef = useRef<number | null>(null);
  const expiryTimerRef = useRef<number | null>(null);
  const popupRef = useRef<Window | null>(null);
  const lifecycleRef = useRef(0);
  const cleanupClaimRef = useRef<Set<string>>(new Set());
  const releaseSentRef = useRef<Set<string>>(new Set());
  const cancelSentRef = useRef<Set<string>>(new Set());
  const openUncertainRef = useRef<string | null>(null);

  function setBusyState(value: Busy) {
    busyRef.current = value;
    setBusy(value);
  }

  function setUnresolvedAttempt(value: UnresolvedAttempt | null) {
    unresolvedRef.current = value;
    setUnresolvedAttemptState(value);
  }

  function markOpenUncertain(requestId: string) {
    openUncertainRef.current = requestId;
    setOpenUncertainId(requestId);
  }

  function clearOpenUncertain(requestId: string) {
    if (openUncertainRef.current !== requestId) return;
    openUncertainRef.current = null;
    setOpenUncertainId(null);
  }

  function resetOpenUncertain() {
    openUncertainRef.current = null;
    setOpenUncertainId(null);
  }

  function sendRelease(requestId: string, allowFallback = true) {
    if (releaseSentRef.current.has(requestId)) return;
    releaseSentRef.current.add(requestId);
    try {
      void api<unknown>("connection.release", { requestId }).catch(error => {
        // Release is only valid for a consumed handoff. If a race left it unconsumed,
        // fall back to cancel once; both sets prevent looping.
        if (allowFallback && isConflictError(error)) sendCancel(requestId, false);
      });
    } catch {
      if (allowFallback && !cancelSentRef.current.has(requestId)) sendCancel(requestId, false);
    }
  }

  function sendCancel(requestId: string, allowFallback = true) {
    if (cancelSentRef.current.has(requestId)) return;
    cancelSentRef.current.add(requestId);
    try {
      void api<unknown>("connection.cancel", { requestId }).catch(error => {
        // Cancel on an already-consumed handoff conflicts; release is the single fallback.
        if (allowFallback && isConflictError(error)) sendRelease(requestId, false);
      });
    } catch {
      if (allowFallback && !releaseSentRef.current.has(requestId)) sendRelease(requestId, false);
    }
  }

  function disposeRequest(target: Connection, wasOpened: boolean) {
    if (cleanupClaimRef.current.has(target.requestId)) return;
    if (wasOpened) {
      cleanupClaimRef.current.add(target.requestId);
      sendRelease(target.requestId);
      return;
    }
    if (target.state !== "pending" && target.state !== "approved") return;
    cleanupClaimRef.current.add(target.requestId);
    sendCancel(target.requestId);
  }

  function clearTimers() {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (expiryTimerRef.current !== null) {
      window.clearTimeout(expiryTimerRef.current);
      expiryTimerRef.current = null;
    }
  }

  function begin() {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++seqRef.current;
    const lifecycle = lifecycleRef.current;
    return {
      controller,
      isCurrent: () => lifecycle === lifecycleRef.current && seq === seqRef.current && !controller.signal.aborted,
    };
  }

  // Mutations may already have been accepted by the server, so they are never aborted by
  // close, unmount, or a permission reload. Their late responses are cleaned up by id.
  function beginMutation() {
    controllerRef.current?.abort();
    controllerRef.current = null;
    const signal = new AbortController().signal;
    const seq = ++seqRef.current;
    const lifecycle = lifecycleRef.current;
    return {
      signal,
      isLive: () => lifecycle === lifecycleRef.current,
      isCurrent: () => lifecycle === lifecycleRef.current && seq === seqRef.current,
    };
  }

  function applyRequest(next: Connection) {
    const current = requestRef.current;
    // Never replace an in-flight request with a different request id.
    if (current !== null && current.requestId !== next.requestId && !isTerminalState(current.state)) return;
    requestRef.current = next;
    setRequest(next);
    setNow(Date.now());
    if (isTerminalState(next.state)) {
      setPopupBlocked(false);
      clearOpenUncertain(next.requestId);
    }
  }

  async function loadList(showBusy: boolean) {
    if (showBusy && busyRef.current !== null) return;
    const { controller, isCurrent } = begin();
    if (showBusy) setBusyState("list");
    if (list === null) setListMode("loading");
    try {
      const raw = await api<unknown>("connection.list", {}, controller.signal);
      if (!isCurrent()) return;
      const parsed = parseList(raw);
      if (parsed === null) {
        setList(null);
        setListMode("ready");
        setError(text(ko, "The server returned an unexpected launch status.", "서버가 예상하지 못한 실행 상태를 반환했습니다."));
        retryRef.current = () => { void loadList(true); };
        return;
      }
      setList(parsed);
      setListMode("ready");
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        setList(null);
        setListMode("ready");
        onPermissionDenied();
        return;
      }
      if (unsupportedError(caught)) {
        setList(null);
        setListMode("unsupported");
        setError(null);
        retryRef.current = null;
        return;
      }
      setList(null);
      setListMode("ready");
      setError(describeError(caught, ko));
      retryRef.current = () => { void loadList(true); };
    } finally {
      if (isCurrent() && showBusy) setBusyState(null);
    }
  }

  async function refreshStatus(requestId: string) {
    if (busyRef.current !== null) return;
    const { controller, isCurrent } = begin();
    try {
      const raw = await api<unknown>("connection.status", { requestId }, controller.signal);
      if (!isCurrent()) return;
      const parsed = parseConnection(raw);
      if (parsed === null || parsed.requestId !== requestId) {
        setError(text(ko, "The server returned an unexpected consent status.", "서버가 예상하지 못한 동의 상태를 반환했습니다."));
        retryRef.current = () => { void refreshStatus(requestId); };
        return;
      }
      const openedKnown = typeof parsed.opened === "boolean";
      if (openUncertainRef.current === requestId && !openedKnown) {
        // Missing or null `opened` cannot reconcile an uncertain open; keep the
        // lock and leave a manual status retry instead of treating it as false.
        setError(text(
          ko,
          "The server returned an incomplete consent status, so whether the handoff was consumed is still unknown. Refresh the status before trying to open again.",
          "서버가 불완전한 동의 상태를 반환해 인계 사용 여부를 아직 확인할 수 없습니다. 다시 열기 전에 상태를 새로 고치세요.",
        ));
        retryRef.current = () => { void refreshStatus(requestId); };
        return;
      }
      // Only an explicit boolean `opened` reconciles whether the one-time open
      // was consumed. Legacy payloads without the field are still accepted elsewhere.
      if (openedKnown) {
        clearOpenUncertain(requestId);
        if (parsed.opened === true && !openedRef.current) {
          openedRef.current = true;
          setOpened(true);
          setHandoffNote(previous => previous === null ? "consumed" : previous);
          setPopupBlocked(false);
        }
      }
      applyRequest(parsed);
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        onPermissionDenied();
        return;
      }
      setError(describeError(caught, ko));
      retryRef.current = () => { void refreshStatus(requestId); };
    } finally {
      // Advance the poll epoch for every completion so identical repeated errors
      // still schedule the next status check.
      if (isCurrent()) setPollEpoch(epoch => epoch + 1);
    }
  }

  async function chooseTarget(spec: TargetSpec) {
    if (busyRef.current !== null) return;
    const active = requestRef.current;
    if (active !== null && !isTerminalState(active.state)) return;
    const { controller, isCurrent } = begin();
    setBusyState("revalidate");
    setError(null);
    retryRef.current = null;
    setConfirm(null);
    try {
      const raw = await api<unknown>("connection.list", {}, controller.signal);
      if (!isCurrent()) return;
      const parsed = parseList(raw);
      if (parsed === null) {
        setError(text(ko, "The server returned an unexpected launch status.", "서버가 예상하지 못한 실행 상태를 반환했습니다."));
        retryRef.current = () => { void chooseTarget(spec); };
        return;
      }
      setList(parsed);
      setListMode("ready");
      const reason = targetReason(spec, parsed, "ready", rowId, rowGeneration, canTerminal, ko);
      if (reason !== null) {
        setError(reason);
        retryRef.current = () => { void chooseTarget(spec); };
        return;
      }
      const match = deviceMatch(parsed, rowId, rowGeneration);
      if (match.device === null) {
        setError(text(ko, "This device is not eligible for remote launch in your current scope.", "이 기기는 현재 범위에서 원격 실행 대상이 아닙니다."));
        retryRef.current = () => { void chooseTarget(spec); };
        return;
      }
      const pending = unresolvedRef.current;
      const scopedPending = pending !== null && pending.rowId === rowId && pending.scopeRevision === scopeRevision
        ? pending
        : null;
      if (scopedPending !== null && !sameAttemptTarget(scopedPending, spec, match.device, rowId, scopeRevision)) {
        setError(text(
          ko,
          "A previous launch request is still unresolved. Retry that attempt or abandon it before starting a different launch.",
          "이전 실행 요청이 아직 확인되지 않았습니다. 다른 실행을 시작하기 전에 해당 시도를 다시 시도하거나 포기하세요.",
        ));
        retryRef.current = null;
        return;
      }
      const key = attemptStorageKey(rowId, scopeRevision, spec, match.device);
      const attemptId = scopedPending !== null
        ? scopedPending.target.attemptId
        : attemptIdsRef.current.get(key) ?? crypto.randomUUID();
      attemptIdsRef.current.set(key, attemptId);
      setConfirm({ spec, device: match.device, attemptId });
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        onPermissionDenied();
        return;
      }
      if (unsupportedError(caught)) {
        setList(null);
        setListMode("unsupported");
        setError(null);
        retryRef.current = null;
        return;
      }
      setError(describeError(caught, ko));
      retryRef.current = () => { void chooseTarget(spec); };
    } finally {
      if (isCurrent()) setBusyState(null);
    }
  }

  async function startRequest(target: ConfirmTarget) {
    if (busyRef.current !== null) return;
    const existing = requestRef.current;
    if (existing !== null && !isTerminalState(existing.state)) return;
    const pending = unresolvedRef.current;
    const scopedPending = pending !== null && pending.rowId === rowId && pending.scopeRevision === scopeRevision
      ? pending
      : null;
    if (scopedPending !== null &&
        (!sameAttemptTarget(scopedPending, target.spec, target.device, rowId, scopeRevision) ||
         scopedPending.target.attemptId !== target.attemptId)) return;
    const mutation = beginMutation();
    setBusyState("request");
    setError(null);
    try {
      const raw = await api<unknown>("connection.request", {
        attemptId: target.attemptId,
        id: target.device.id,
        generation: target.device.generation,
        mode: target.spec.mode,
        client: target.spec.client,
      }, mutation.signal);
      const parsed = parseConnection(raw);
      if (!mutation.isCurrent()) {
        if (parsed !== null) disposeRequest(parsed, false);
        return;
      }
      if (parsed === null || parsed.id !== target.device.id || parsed.generation !== target.device.generation ||
          parsed.mode !== target.spec.mode || parsed.client !== target.spec.client) {
        if (parsed !== null) disposeRequest(parsed, false);
        setUnresolvedAttempt({ target, rowId, scopeRevision });
        setError(text(ko, "The server returned an unexpected access request.", "서버가 예상하지 못한 접근 요청을 반환했습니다."));
        retryRef.current = () => { void startRequest(target); };
        return;
      }
      attemptIdsRef.current.delete(attemptStorageKey(rowId, scopeRevision, target.spec, target.device));
      setUnresolvedAttempt(null);
      openedRef.current = false;
      resetOpenUncertain();
      applyRequest(parsed);
      setOpened(false);
      setHandoffNote(null);
      setPopupBlocked(false);
      setConfirm(null);
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      if (!mutation.isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        attemptIdsRef.current.delete(attemptStorageKey(rowId, scopeRevision, target.spec, target.device));
        setUnresolvedAttempt(null);
        onPermissionDenied();
        return;
      }
      if (isIndeterminateLaunchFailure(caught)) {
        setUnresolvedAttempt({ target, rowId, scopeRevision });
      } else {
        attemptIdsRef.current.delete(attemptStorageKey(rowId, scopeRevision, target.spec, target.device));
        setUnresolvedAttempt(null);
      }
      setError(describeError(caught, ko));
      retryRef.current = () => { void startRequest(target); };
    } finally {
      if (mutation.isCurrent()) setBusyState(null);
    }
  }

  async function cancelRequest() {
    const active = requestRef.current;
    if (active === null || busyRef.current !== null) return;
    if (openedRef.current || (active.state !== "pending" && active.state !== "approved")) return;
    if (cleanupClaimRef.current.has(active.requestId)) return;
    cleanupClaimRef.current.add(active.requestId);
    cancelSentRef.current.add(active.requestId);
    const mutation = beginMutation();
    setBusyState("cancel");
    setError(null);
    setPopupBlocked(false);
    try {
      const raw = await api<unknown>("connection.cancel", { requestId: active.requestId }, mutation.signal);
      const parsed = parseConnection(raw);
      if (!mutation.isCurrent()) {
        if (!mutation.isLive() && (parsed === null || !isTerminalState(parsed.state))) {
          cleanupClaimRef.current.delete(active.requestId);
          cancelSentRef.current.delete(active.requestId);
          // Approved before being opened: cancel again rather than release.
          sendCancel(active.requestId);
        }
        return;
      }
      if (parsed === null || parsed.requestId !== active.requestId) {
        cleanupClaimRef.current.delete(active.requestId);
        cancelSentRef.current.delete(active.requestId);
        setError(text(ko, "The server returned an unexpected consent status.", "서버가 예상하지 못한 동의 상태를 반환했습니다."));
        retryRef.current = () => { void cancelRequest(); };
        return;
      }
      if (!isTerminalState(parsed.state)) cleanupClaimRef.current.delete(active.requestId);
      cancelSentRef.current.delete(active.requestId);
      applyRequest(parsed);
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      const conflict = isConflictError(caught);
      if (conflict) {
        cleanupClaimRef.current.add(active.requestId);
        sendRelease(active.requestId);
      } else {
        cleanupClaimRef.current.delete(active.requestId);
        cancelSentRef.current.delete(active.requestId);
        if (!mutation.isLive()) {
          cleanupClaimRef.current.add(active.requestId);
          sendCancel(active.requestId);
        }
      }
      if (!mutation.isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        onPermissionDenied();
        return;
      }
      setError(describeError(caught, ko));
      retryRef.current = conflict
        ? () => { void refreshStatus(active.requestId); }
        : () => { void cancelRequest(); };
    } finally {
      if (mutation.isCurrent()) setBusyState(null);
    }
  }

  async function openController() {
    const active = requestRef.current;
    if (active === null || !isReadyToOpen(active) || openedRef.current || busyRef.current !== null || error !== null) return;
    if (openUncertainRef.current === active.requestId) return;
    if (Date.now() >= active.expiresAt) {
      setNow(Date.now());
      return;
    }
    // Reserve the tab synchronously while this click still has user activation.
    let reserved: Window | null = null;
    try {
      reserved = window.open("about:blank", "_blank");
    } catch {
      reserved = null;
    }
    if (reserved === null) {
      setPopupBlocked(true);
      setHandoffNote(null);
      setError(null);
      retryRef.current = null;
      return;
    }
    try {
      reserved.opener = null;
    } catch {
      // Detaching the opener is best effort; the reserved tab is still usable.
    }
    popupRef.current = reserved;
    setPopupBlocked(false);
    const mutation = beginMutation();
    setBusyState("open");
    setError(null);
    setHandoffNote(null);
    const closePendingPopup = () => {
      if (popupRef.current !== null) {
        closePopupWindow(popupRef.current);
        popupRef.current = null;
      }
    };
    const releaseConsumed = async (): Promise<boolean> => {
      cleanupClaimRef.current.add(active.requestId);
      releaseSentRef.current.add(active.requestId);
      let released: Connection | null = null;
      try {
        const releaseRaw = await api<unknown>("connection.release", { requestId: active.requestId }, mutation.signal);
        const releasedParsed = parseConnection(releaseRaw);
        if (releasedParsed !== null && releasedParsed.requestId === active.requestId) released = releasedParsed;
      } catch {
        released = null;
      }
      if (!mutation.isCurrent()) {
        if (released === null) {
          cleanupClaimRef.current.delete(active.requestId);
          releaseSentRef.current.delete(active.requestId);
          if (!mutation.isLive()) sendRelease(active.requestId);
        }
        return released !== null;
      }
      if (released !== null) {
        clearOpenUncertain(active.requestId);
        applyRequest(released);
        return true;
      }
      cleanupClaimRef.current.delete(active.requestId);
      releaseSentRef.current.delete(active.requestId);
      return false;
    };
    try {
      // The one-time handoff may be consumed even if the response is lost or invalid.
      markOpenUncertain(active.requestId);
      const raw = await api<unknown>("connection.open", { requestId: active.requestId }, mutation.signal);
      const parsed = parseOpen(raw);
      if (!mutation.isCurrent()) {
        closePendingPopup();
        if (parsed !== null) disposeRequest(parsed.request, true);
        return;
      }
      if (parsed === null || parsed.request.requestId !== active.requestId) {
        closePendingPopup();
        if (parsed !== null) disposeRequest(parsed.request, true);
        setError(text(ko, "The server returned an unexpected controller destination.", "서버가 예상하지 못한 컨트롤러 대상을 반환했습니다."));
        retryRef.current = () => { void refreshStatus(active.requestId); };
        return;
      }
      clearOpenUncertain(active.requestId);
      openedRef.current = true;
      applyRequest(parsed.request);
      setOpened(true);
      setPopupBlocked(false);
      const url = safeOpenUrl(parsed.origin, parsed.request.mode);
      let failureMessage: string | null = null;
      if (url === null) {
        closePendingPopup();
        failureMessage = text(ko, "The controller destination is not a valid HTTPS URL.", "컨트롤러 대상이 올바른 HTTPS URL이 아닙니다.");
      } else {
        const popup = popupRef.current;
        let navigated = false;
        if (popup !== null && !popup.closed) {
          try {
            popup.location.replace(url.href);
            navigated = true;
            popupRef.current = null;
          } catch {
            navigated = false;
          }
        }
        if (navigated) {
          setHandoffNote("opened");
          setError(null);
          retryRef.current = null;
          return;
        }
        closePendingPopup();
        failureMessage = text(
          ko,
          "The handoff was consumed, but the controller could not be opened in the reserved tab. The stale tab was closed and no second tab was opened.",
          "인계는 사용되었지만 예약한 탭에서 컨트롤러를 열지 못했습니다. 빈 탭을 닫았고 두 번째 탭은 열지 않았습니다.",
        );
      }
      setHandoffNote("failed");
      const released = await releaseConsumed();
      if (!mutation.isCurrent()) return;
      if (!released) {
        setError(
          failureMessage + " " + text(
            ko,
            "The handoff is still open. Release the handoff again or refresh the status to reconcile.",
            "인계가 아직 종료되지 않았습니다. 인계를 다시 종료하거나 상태를 새로 고쳐 확인하세요.",
          ),
        );
        retryRef.current = () => { void refreshStatus(active.requestId); };
        return;
      }
      setError(failureMessage);
      retryRef.current = () => { void refreshStatus(active.requestId); };
    } catch (caught) {
      closePendingPopup();
      if (!mutation.isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        onPermissionDenied();
        return;
      }
      if (isNetworkFailure(caught)) {
        setError(text(
          ko,
          "The connection was lost after opening was attempted. The one-time handoff may already be consumed; refresh the status before trying again. It will not be opened twice.",
          "열기를 시도한 뒤 연결이 끊겼습니다. 일회용 인계가 이미 사용되었을 수 있으므로 다시 시도하기 전에 상태를 새로 고치세요. 두 번 열리지 않습니다.",
        ));
      } else {
        setError(describeError(caught, ko));
      }
      retryRef.current = () => { void refreshStatus(active.requestId); };
    } finally {
      if (mutation.isCurrent()) setBusyState(null);
    }
  }

  async function releaseHandoff(requestId: string) {
    const active = requestRef.current;
    if (active === null || active.requestId !== requestId || busyRef.current !== null) return;
    if (!openedRef.current || isTerminalState(active.state)) return;
    const mutation = beginMutation();
    cleanupClaimRef.current.add(requestId);
    releaseSentRef.current.add(requestId);
    setBusyState("release");
    setError(null);
    try {
      const raw = await api<unknown>("connection.release", { requestId }, mutation.signal);
      const parsed = parseConnection(raw);
      if (!mutation.isCurrent()) {
        if (parsed === null || parsed.requestId !== requestId || !isTerminalState(parsed.state)) {
          cleanupClaimRef.current.delete(requestId);
          releaseSentRef.current.delete(requestId);
          if (!mutation.isLive()) {
            cleanupClaimRef.current.add(requestId);
            sendRelease(requestId);
          }
        }
        return;
      }
      if (parsed === null || parsed.requestId !== requestId) {
        cleanupClaimRef.current.delete(requestId);
        releaseSentRef.current.delete(requestId);
        setError(text(ko, "The server returned an unexpected handoff status.", "서버가 예상하지 못한 인계 상태를 반환했습니다."));
        retryRef.current = () => { void refreshStatus(requestId); };
        return;
      }
      applyRequest(parsed);
      if (!isTerminalState(parsed.state)) {
        cleanupClaimRef.current.delete(requestId);
        releaseSentRef.current.delete(requestId);
        setError(text(ko, "The handoff was not released yet. Refresh the status or try again.", "인계가 아직 종료되지 않았습니다. 상태를 새로 고치거나 다시 시도하세요."));
        retryRef.current = () => { void refreshStatus(requestId); };
        return;
      }
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      cleanupClaimRef.current.delete(requestId);
      releaseSentRef.current.delete(requestId);
      if (!mutation.isLive()) {
        cleanupClaimRef.current.add(requestId);
        sendRelease(requestId);
      }
      if (!mutation.isCurrent()) return;
      if (isAuthError(caught) && onPermissionDenied !== undefined) {
        onPermissionDenied();
        return;
      }
      if (isConflictError(caught)) {
        setError(text(ko, "The handoff state changed. Refresh the status to reconcile.", "인계 상태가 바뀌었습니다. 상태를 새로 고쳐 확인하세요."));
        retryRef.current = () => { void refreshStatus(requestId); };
      } else {
        setError(describeError(caught, ko));
        retryRef.current = () => { void releaseHandoff(requestId); };
      }
    } finally {
      if (mutation.isCurrent()) setBusyState(null);
    }
  }

  function dismissConfirm() {
    if (busyRef.current !== null) return;
    retryRef.current = null;
    setConfirm(null);
    setError(null);
  }

  function abandonUnresolvedAttempt() {
    if (busyRef.current !== null) return;
    retryRef.current = null;
    setUnresolvedAttempt(null);
    setConfirm(null);
    setError(null);
  }

  useEffect(() => {
    lifecycleRef.current += 1;
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    clearTimers();
    requestRef.current = null;
    openedRef.current = false;
    retryRef.current = null;
    unresolvedRef.current = null;
    attemptIdsRef.current.clear();
    setList(null);
    setListMode("loading");
    setRequest(null);
    setOpened(false);
    setHandoffNote(null);
    setPopupBlocked(false);
    resetOpenUncertain();
    setConfirm(null);
    setUnresolvedAttemptState(null);
    setError(null);
    setNow(Date.now());
    setBusyState(null);
    void loadList(true);
    return () => {
      lifecycleRef.current += 1;
      seqRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
      clearTimers();
      const pendingPopup = popupRef.current;
      popupRef.current = null;
      closePopupWindow(pendingPopup);
      const active = requestRef.current;
      if (active !== null) disposeRequest(active, openedRef.current);
      requestRef.current = null;
      openUncertainRef.current = null;
      unresolvedRef.current = null;
      attemptIdsRef.current.clear();
      openedRef.current = false;
    };
    // Loads only when the device, scope, API, target mode, or applied version changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowId, scopeRevision, api, rowGeneration, terminalOnly]);

  const pollableRequest = request !== null && (request.state === "pending" || request.state === "approved") &&
    busy === null && (error === null || opened);
  useEffect(() => {
    if (!pollableRequest || request === null) return;
    const requestId = request.requestId;
    const timer = window.setTimeout(() => {
      pollTimerRef.current = null;
      void refreshStatus(requestId);
    }, 3000);
    pollTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (pollTimerRef.current === timer) pollTimerRef.current = null;
    };
    // A new request object, status update, or completed poll epoch schedules the next
    // status check for pending or unconsumed approved requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollableRequest, request, busy, error, opened, api, scopeRevision, pollEpoch]);

  useEffect(() => {
    if (request === null || opened || (request.state !== "pending" && request.state !== "approved")) return;
    const expiresAt = request.expiresAt;
    setNow(Date.now());
    const delay = expiresAt - Date.now();
    if (delay <= 0) return;
    const timer = window.setTimeout(() => {
      expiryTimerRef.current = null;
      setNow(Date.now());
    }, delay);
    expiryTimerRef.current = timer;
    return () => {
      window.clearTimeout(timer);
      if (expiryTimerRef.current === timer) expiryTimerRef.current = null;
    };
  }, [request, opened, scopeRevision]);

  const expired = request !== null && !opened && now >= request.expiresAt;
  const requestTerminal = request !== null && isTerminalState(request.state);
  const openUncertain = request !== null && !requestTerminal && openUncertainId === request.requestId;
  const canOpen = request !== null && !requestTerminal && isReadyToOpen(request) && !opened && !expired &&
    busy === null && error === null && !openUncertain;
  const activePreOpen = request !== null && !opened && (request.state === "pending" || request.state === "approved");
  const blockingRequest = request !== null && !isTerminalState(request.state);
  const unresolvedScoped = unresolvedAttempt !== null && unresolvedAttempt.rowId === rowId &&
    unresolvedAttempt.scopeRevision === scopeRevision ? unresolvedAttempt : null;
  const activeKey: TargetKey | null = confirm?.spec.key ??
    (activePreOpen && request !== null ? targetKeyForRequest(request) : null);
  const targetSpecs = terminalOnly ? TARGETS.filter(spec => spec.key === "cli") : TARGETS;
  const targetRows = targetSpecs.map(spec => {
    const availability = targetReason(spec, list, listMode, rowId, rowGeneration, canTerminal, ko);
    const blocked = blockingRequest
      ? text(ko, "Finish or cancel the current request first.", "현재 요청을 완료하거나 취소한 뒤 다시 시도하세요.")
      : unresolvedScoped !== null && unresolvedScoped.target.spec.key !== spec.key
        ? text(
          ko,
          "Recover or abandon the previous launch attempt first.",
          "이전 실행 시도를 다시 시도하거나 포기한 뒤 선택하세요.",
        )
        : busy !== null
          ? text(ko, "A request is in progress.", "요청을 처리하는 중입니다.")
          : null;
    return { spec, reason: blocked ?? availability };
  });

  const requestToneValue = request === null ? "idle" : requestTone(request, opened, handoffNote);
  const retry = retryRef.current;

  return (
    <section className="rc-connection" aria-labelledby={titleId} data-testid="connection-panel" lang={ko ? "ko" : "en"}>
      <header className="rc-connection__head">
        <div className="rc-connection__heading">
          <h4 className="rc-connection__title" id={titleId}>{text(ko, "Remote launch", "원격 실행")}</h4>
          <p className="rc-connection__hint" id={hintId}>
            <IconInfo size={13} />
            <span>
              {text(
                ko,
                "Asks the device for consent, then opens the configured controller once. This is a handoff, not a remote session.",
                "기기에 동의를 요청한 뒤 구성된 컨트롤러를 한 번 엽니다. 원격 세션이 아닌 인계입니다.",
              )}
            </span>
          </p>
        </div>
        <button type="button" className="rc-connection__refresh" data-testid="connection-refresh"
          onClick={() => { void loadList(true); }} disabled={busy !== null}
          aria-label={text(ko, "Refresh launch availability", "실행 가능 여부 새로고침")}
          title={text(ko, "Refresh launch availability", "실행 가능 여부 새로고침")}>
          <IconRefresh size={14} />
        </button>
      </header>

      {listMode === "unsupported" && (
        <p className="rc-connection__notice" role="status" data-testid="connection-unsupported">
          {text(
            ko,
            "Remote launch is not available on this server. Report recheck controls are unaffected.",
            "이 서버에서는 원격 실행을 사용할 수 없습니다. 보고 재확인 기능은 그대로 사용할 수 있습니다.",
          )}
        </p>
      )}

      <ul className="rc-connection__list" aria-describedby={hintId}>
        {targetRows.map(({ spec, reason }) => {
          const reasonId = `${reasonBaseId}-${spec.key}`;
          const active = activeKey === spec.key;
          const label = ko ? spec.label[1] : spec.label[0];
          return (
            <li key={spec.key} className="rc-connection__item">
              <button type="button" className="rc-connection__button" data-testid={`connection-launch-${spec.key}`}
                data-active={active ? "true" : "false"}
                disabled={reason !== null}
                title={reason ?? (spec.key === "cli"
                  ? text(ko, "Terminal workspace (#/console/terminal)", "터미널 작업 공간 (#/console/terminal)")
                  : label)}
                aria-describedby={reason !== null ? reasonId : undefined}
                onClick={() => { void chooseTarget(spec); }}>
                {spec.key === "cli" ? <IconTerminal size={15} /> : <IconMonitor size={15} />}
                <span>{label}</span>
              </button>
              {reason !== null && <span id={reasonId} className="rc-connection__reason">{reason}</span>}
            </li>
          );
        })}
      </ul>

      {error !== null && (
        <div className="rc-connection__error" role="alert" data-testid="connection-error">
          <IconWarn size={15} />
          <div className="rc-connection__error-body">
            <p>{error}</p>
            {retry !== null && (
              <button type="button" data-testid="connection-retry" disabled={busy !== null}
                onClick={() => {
                  const action = retryRef.current;
                  if (action !== null) action();
                }}>
                {text(ko, "Try again", "다시 시도")}
              </button>
            )}
          </div>
        </div>
      )}

      {unresolvedScoped !== null && confirm === null && (
        <div className="rc-connection__notice" role="status" data-testid="connection-unresolved">
          <p>
            {text(
              ko,
              "A previous launch request for this device is unresolved. Retry the same target, or abandon the attempt before choosing a different target.",
              "이 기기의 이전 실행 요청이 아직 확인되지 않았습니다. 같은 대상을 다시 시도하거나, 다른 대상을 선택하기 전에 시도를 포기하세요.",
            )}
          </p>
          <button type="button" className="rc-connection__secondary" data-testid="connection-abandon"
            disabled={busy !== null} onClick={() => { abandonUnresolvedAttempt(); }}>
            {text(ko, "Abandon attempt", "시도 포기")}
          </button>
        </div>
      )}

      {confirm !== null && !activePreOpen && (
        <div className="rc-connection__card" data-tone="info" data-testid="connection-confirm" role="group"
          aria-label={text(ko, "Confirm remote launch target", "원격 실행 대상 확인")}>
          <strong>{text(ko, "Confirm target", "대상 확인")}: {ko ? confirm.spec.label[1] : confirm.spec.label[0]}</strong>
          <dl className="rc-connection__facts">
            <div>
              <dt>{text(ko, "Device", "기기")}</dt>
              <dd>{confirm.device.name}</dd>
            </div>
            <div>
              <dt>{text(ko, "Site", "사이트")}</dt>
              <dd>{confirm.device.site}</dd>
            </div>
            {confirm.device.group !== null && (
              <div>
                <dt>{text(ko, "Group", "그룹")}</dt>
                <dd>{confirm.device.group}</dd>
              </div>
            )}
            <div>
              <dt>{text(ko, "Applied version", "적용 버전")}</dt>
              <dd>{confirm.device.generation}</dd>
            </div>
            <div>
              <dt>{text(ko, "Auth", "인증")}</dt>
              <dd>{text(ko, "Verified", "확인됨")}</dd>
            </div>
            <div>
              <dt>{text(ko, "Route", "경로")}</dt>
              <dd>{routeLabel(confirm.device.route, ko)}</dd>
            </div>
            <div>
              <dt>{text(ko, "Consent", "동의")}</dt>
              <dd>{confirm.device.requireOtp
                ? text(ko, "One-time code required", "일회용 코드 필요")
                : text(ko, "Device approval required", "기기 승인 필요")}</dd>
            </div>
          </dl>
          <p className="rc-connection__copy">
            {text(
              ko,
              "Requesting access asks this device for consent. After approval you must separately confirm opening the controller. Opening the controller is a handoff only, and the local host confirms access independently.",
              "접근을 요청하면 이 기기에 동의를 요청합니다. 승인 후 컨트롤러 열기를 별도로 확인해야 합니다. 컨트롤러 열기는 인계일 뿐이며 로컬 호스트가 접근을 독립적으로 확인합니다.",
            )}
          </p>
          <div className="rc-connection__actions">
            <button type="button" className="rc-connection__primary" data-testid="connection-confirm-request"
              disabled={busy !== null} onClick={() => { void startRequest(confirm); }}>
              {busy === "request" ? text(ko, "Requesting…", "요청 중…") : text(ko, "Request device consent", "기기 동의 요청")}
            </button>
            <button type="button" className="rc-connection__secondary" data-testid="connection-confirm-back"
              disabled={busy !== null} onClick={() => { dismissConfirm(); }}>
              {text(ko, "Back", "뒤로")}
            </button>
            {unresolvedScoped !== null && unresolvedScoped.target.attemptId === confirm.attemptId && (
              <button type="button" className="rc-connection__secondary" data-testid="connection-abandon"
                disabled={busy !== null} onClick={() => { abandonUnresolvedAttempt(); }}>
                {text(ko, "Abandon attempt", "시도 포기")}
              </button>
            )}
          </div>
        </div>
      )}

      {request !== null && (
        <div className="rc-connection__card" data-tone={requestToneValue} data-testid="connection-request"
          role="status" aria-live="polite">
          <div className="rc-connection__request-head">
            <span className="rc-connection__dot" aria-hidden="true" />
            <strong>{requestStateLabel(request, opened, handoffNote, ko)}</strong>
          </div>
          <p className="rc-connection__copy">{requestStateDescription(request, opened, handoffNote, ko)}</p>
          {expired && (request.state === "pending" || request.state === "approved") && (
            <p className="rc-connection__reason" data-testid="connection-expired">
              {isReadyToOpen(request)
                ? text(
                  ko,
                  "This approved access request has expired before it was opened. Opening the controller is disabled; refresh the status before trying again.",
                  "승인된 접근 요청이 열리기 전에 만료되었습니다. 컨트롤러 열기가 비활성화되었습니다. 다시 시도하기 전에 상태를 새로 고치세요.",
                )
                : text(
                  ko,
                  "This access request has expired while waiting for device consent or administrator approval. Opening the controller is disabled; refresh the status before trying again.",
                  "기기 동의 또는 관리자 승인을 기다리는 동안 이 접근 요청이 만료되었습니다. 컨트롤러 열기가 비활성화되었습니다. 다시 시도하기 전에 상태를 새로 고치세요.",
                )}
            </p>
          )}
          {openUncertain && !opened && (
            <div className="rc-connection__error" role="alert" data-testid="connection-open-uncertain">
              <IconWarn size={15} />
              <div className="rc-connection__error-body">
                <p>
                  {text(
                    ko,
                    "Opening was attempted, but the server response was lost or incomplete. The one-time handoff may already be consumed, so opening is disabled to avoid a double open. Refresh the status before trying again.",
                    "열기를 시도했지만 서버 응답을 받지 못했거나 응답이 불완전했습니다. 일회용 인계가 이미 사용되었을 수 있으므로 중복 열기를 막기 위해 열기가 비활성화되었습니다. 다시 시도하기 전에 상태를 새로 고치세요.",
                  )}
                </p>
                <button type="button" data-testid="connection-reconcile" disabled={busy !== null}
                  onClick={() => { void refreshStatus(request.requestId); }}>
                  {text(ko, "Refresh status", "상태 새로 고침")}
                </button>
              </div>
            </div>
          )}
          <dl className="rc-connection__facts">
            <div>
              <dt>{text(ko, "Target", "대상")}</dt>
              <dd>{requestTargetLabel(request, ko)}</dd>
            </div>
            <div>
              <dt>{text(ko, "Request", "요청")}</dt>
              <dd><code>{request.requestId}</code></dd>
            </div>
            <div>
              <dt>{text(ko, "Issued", "발급")}</dt>
              <dd>{formatTimestamp(request.issuedAt, ko)}</dd>
            </div>
            <div>
              <dt>{text(ko, "Expires", "만료")}</dt>
              <dd>{formatTimestamp(request.expiresAt, ko)}</dd>
            </div>
          </dl>
          {request.reason !== null && request.reason.length > 0 && (
            <p className="rc-connection__reason">{text(ko, "Reason", "사유")}: {request.reason}</p>
          )}
          {!requestTerminal && handoffNote === "opened" && (
            <p className="rc-connection__handoff" data-testid="connection-handoff-opened">
              {text(
                ko,
                "Handoff consumed. Navigation to the controller was requested in a new tab; this is not a remote connection and the local host confirms access independently.",
                "인계가 사용되었습니다. 새 탭에서 컨트롤러로의 이동을 요청했으며 원격 연결이 아니고 로컬 호스트가 접근을 독립적으로 확인합니다.",
              )}
            </p>
          )}
          {!requestTerminal && handoffNote === "blocked" && (
            <p className="rc-connection__handoff" data-state="blocked" data-testid="connection-handoff-blocked">
              {text(
                ko,
                "The one-time handoff was consumed, but the browser blocked the new tab. Allow pop-ups for this site and request access again.",
                "일회용 인계는 사용되었지만 브라우저가 새 탭을 차단했습니다. 이 사이트의 팝업을 허용한 뒤 다시 요청하세요.",
              )}
            </p>
          )}
          {!requestTerminal && handoffNote === "consumed" && (
            <p className="rc-connection__handoff" data-state="consumed" data-testid="connection-handoff-consumed">
              {text(
                ko,
                "The one-time handoff is consumed on the server, but navigation to the controller was not confirmed. It will not be opened again; release it or refresh the status to reconcile. This does not confirm a remote connection or live session.",
                "일회용 인계는 서버에서 사용되었지만 컨트롤러로의 이동은 확인되지 않았습니다. 다시 열지 않으며, 인계를 종료하거나 상태를 새로 고쳐 확인하세요. 이는 원격 연결이나 실시간 세션을 확인하지 않습니다.",
              )}
            </p>
          )}
          {!requestTerminal && handoffNote === "failed" && (
            <p className="rc-connection__handoff" data-state="failed" data-testid="connection-handoff-failed">
              {text(
                ko,
                "The one-time handoff was consumed, but the controller could not be opened in the reserved tab. The stale blank tab was closed and no second tab was opened.",
                "일회용 인계는 사용되었지만 예약한 탭에서 컨트롤러를 열지 못했습니다. 빈 탭을 닫았고 두 번째 탭은 열지 않았습니다.",
              )}
            </p>
          )}
          {!requestTerminal && popupBlocked && !opened && (
            <div className="rc-connection__error" role="alert" data-testid="connection-popup-blocked">
              <IconWarn size={15} />
              <div className="rc-connection__error-body">
                <p>
                  {text(
                    ko,
                    "The browser blocked the new tab, so the controller was not opened and the one-time handoff is still unused. Allow pop-ups for this site, then try opening the controller again.",
                    "브라우저가 새 탭을 차단해 컨트롤러가 열리지 않았고 일회용 인계는 아직 사용되지 않았습니다. 이 사이트의 팝업을 허용한 뒤 컨트롤러 열기를 다시 시도하세요.",
                  )}
                </p>
                <button type="button" data-testid="connection-popup-retry"
                  disabled={!canOpen}
                  onClick={() => { void openController(); }}>
                  {text(ko, "Try opening again", "다시 열기")}
                </button>
              </div>
            </div>
          )}
          {!opened && (request.state === "pending" || request.state === "approved") && (
            <div className="rc-connection__actions">
              {request.state === "approved" && (
                <button type="button" className="rc-connection__primary" data-testid="connection-open"
                  disabled={!canOpen}
                  onClick={() => { void openController(); }}>
                  {busy === "open" ? text(ko, "Opening…", "여는 중…") : text(ko, "Open controller", "컨트롤러 열기")}
                </button>
              )}
              <button type="button" className="rc-connection__secondary" data-testid="connection-cancel"
                disabled={busy !== null} onClick={() => { void cancelRequest(); }}>
                {busy === "cancel" ? text(ko, "Cancelling…", "취소 중…") : text(ko, "Cancel request", "요청 취소")}
              </button>
            </div>
          )}
          {opened && !isTerminalState(request.state) && (
            <div className="rc-connection__actions">
              <button type="button" className="rc-connection__secondary" data-testid="connection-release"
                disabled={busy !== null} onClick={() => { void releaseHandoff(request.requestId); }}>
                {busy === "release" ? text(ko, "Releasing…", "종료 중…") : text(ko, "Release handoff", "인계 종료")}
              </button>
              <button type="button" className="rc-connection__secondary" data-testid="connection-reconcile"
                disabled={busy !== null} onClick={() => { void refreshStatus(request.requestId); }}>
                {text(ko, "Refresh status", "상태 새로 고침")}
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
