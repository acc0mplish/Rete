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
};

type ConnectionState = "pending" | "approved" | "rejected" | "cancelled" | "expired" | "released" | "revoked";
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
type ConfirmTarget = { readonly spec: TargetSpec; readonly device: LaunchDevice };
type Busy = "list" | "revalidate" | "request" | "status" | "cancel" | "open" | null;
type HandoffNote = "opened" | "blocked" | null;

const CONNECTION_STATES: readonly ConnectionState[] = [
  "pending", "approved", "rejected", "cancelled", "expired", "released", "revoked",
];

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
  return {
    requestId, id, generation, mode, client, state: state as ConnectionState, issuedAt, expiresAt, reason,
    consent: parsedConsent, approval: parsedApproval,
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

function requestStateLabel(request: Connection, ko: boolean): string {
  const { state, consent, approval } = request;
  if (state === "cancelled") return text(ko, "Cancelled", "취소됨");
  if (state === "expired") return text(ko, "Expired", "만료됨");
  if (state === "released") return text(ko, "Released", "종료됨");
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
  if (state === "approved" && isReadyToOpen(request)) {
    return text(ko, "Approved — ready to open", "승인됨 — 열기 준비");
  }
  return waitingLabel(consent, approval, ko, state === "approved");
}

function requestStateDescription(request: Connection, opened: boolean, ko: boolean): string {
  const { state, consent, approval } = request;
  if (state === "cancelled") {
    return text(ko, "This access request was cancelled before opening.", "컨트롤러를 열기 전에 이 접근 요청이 취소되었습니다.");
  }
  if (state === "expired") {
    return text(ko, "This access request expired before consent was approved.", "동의가 승인되기 전에 이 접근 요청이 만료되었습니다.");
  }
  if (state === "released") {
    return text(ko, "This handoff was released.", "이 인계가 종료되었습니다.");
  }
  if (state === "revoked") {
    if (consent === "revoked") {
      return text(ko, "The device or user withdrew consent for this handoff.", "기기 또는 사용자가 이 인계의 동의를 철회했습니다.");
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
  if (state === "approved") {
    if (opened) {
      return text(
        ko,
        "The one-time handoff was approved. Opening the controller does not confirm that the remote device connected.",
        "일회용 인계가 승인되었습니다. 컨트롤러를 여는 것은 원격 기기가 연결되었음을 확인하지 않습니다.",
      );
    }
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

function requestTone(request: Connection, opened: boolean): "ok" | "pending" | "info" | "bad" | "idle" {
  const { state, consent, approval } = request;
  if (state === "cancelled") return "idle";
  if (state === "released") return "idle";
  if (state === "rejected" || state === "revoked" || state === "expired") return "bad";
  if (opened) return "ok";
  if (state === "pending") {
    if (consent === "denied" || consent === "revoked" || approval === "rejected") return "bad";
    return "pending";
  }
  if (consent === "denied" || consent === "revoked" || approval === "rejected") return "bad";
  return isReadyToOpen(request) ? "info" : "pending";
}

export function ConnectionPanel({
  session, row, ko, admin, terminalOnly = false, expectedGeneration,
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
  const [confirm, setConfirm] = useState<ConfirmTarget | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const requestRef = useRef<Connection | null>(null);
  const openedRef = useRef(false);
  const busyRef = useRef<Busy>(null);
  const retryRef = useRef<(() => void) | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const expiryTimerRef = useRef<number | null>(null);
  const popupRef = useRef<Window | null>(null);

  function setBusyState(value: Busy) {
    busyRef.current = value;
    setBusy(value);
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
    return { controller, isCurrent: () => seq === seqRef.current && !controller.signal.aborted };
  }

  function applyRequest(next: Connection) {
    requestRef.current = next;
    setRequest(next);
    setNow(Date.now());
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
      applyRequest(parsed);
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      setError(describeError(caught, ko));
      retryRef.current = () => { void refreshStatus(requestId); };
    }
  }

  async function chooseTarget(spec: TargetSpec) {
    if (busyRef.current !== null) return;
    const active = requestRef.current;
    if (active !== null && !openedRef.current && (active.state === "pending" || active.state === "approved")) return;
    const { controller, isCurrent } = begin();
    setBusyState("revalidate");
    setError(null);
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
      setConfirm({ spec, device: match.device });
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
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
    const { controller, isCurrent } = begin();
    setBusyState("request");
    setError(null);
    try {
      const raw = await api<unknown>("connection.request", {
        id: target.device.id,
        generation: target.device.generation,
        mode: target.spec.mode,
        client: target.spec.client,
      }, controller.signal);
      if (!isCurrent()) return;
      const parsed = parseConnection(raw);
      if (parsed === null || parsed.id !== target.device.id || parsed.generation !== target.device.generation ||
          parsed.mode !== target.spec.mode || parsed.client !== target.spec.client) {
        setError(text(ko, "The server returned an unexpected access request.", "서버가 예상하지 못한 접근 요청을 반환했습니다."));
        retryRef.current = () => { void startRequest(target); };
        return;
      }
      openedRef.current = false;
      applyRequest(parsed);
      setOpened(false);
      setHandoffNote(null);
      setConfirm(null);
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      setError(describeError(caught, ko));
      retryRef.current = () => { void startRequest(target); };
    } finally {
      if (isCurrent()) setBusyState(null);
    }
  }

  async function cancelRequest() {
    const active = requestRef.current;
    if (active === null || busyRef.current !== null) return;
    if (openedRef.current || (active.state !== "pending" && active.state !== "approved")) return;
    const { controller, isCurrent } = begin();
    setBusyState("cancel");
    setError(null);
    try {
      const raw = await api<unknown>("connection.cancel", { requestId: active.requestId }, controller.signal);
      if (!isCurrent()) return;
      const parsed = parseConnection(raw);
      if (parsed === null || parsed.requestId !== active.requestId) {
        setError(text(ko, "The server returned an unexpected consent status.", "서버가 예상하지 못한 동의 상태를 반환했습니다."));
        retryRef.current = () => { void cancelRequest(); };
        return;
      }
      applyRequest(parsed);
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      setError(describeError(caught, ko));
      retryRef.current = () => { void cancelRequest(); };
    } finally {
      if (isCurrent()) setBusyState(null);
    }
  }

  async function openController() {
    const active = requestRef.current;
    if (active === null || !isReadyToOpen(active) || openedRef.current || busyRef.current !== null || error !== null) return;
    if (Date.now() >= active.expiresAt) {
      setNow(Date.now());
      return;
    }
    const { controller, isCurrent } = begin();
    setBusyState("open");
    setError(null);
    setHandoffNote(null);
    try {
      popupRef.current = window.open("about:blank", "_blank");
      if (popupRef.current !== null) popupRef.current.opener = null;
    } catch {
      popupRef.current = null;
    }
    const closePendingPopup = () => {
      if (popupRef.current !== null) {
        closePopupWindow(popupRef.current);
        popupRef.current = null;
      }
    };
    try {
      const raw = await api<unknown>("connection.open", { requestId: active.requestId }, controller.signal);
      if (!isCurrent()) {
        closePendingPopup();
        return;
      }
      const parsed = parseOpen(raw);
      if (parsed === null || parsed.request.requestId !== active.requestId) {
        closePendingPopup();
        setError(text(ko, "The server returned an unexpected controller destination.", "서버가 예상하지 못한 컨트롤러 대상을 반환했습니다."));
        retryRef.current = () => { void refreshStatus(active.requestId); };
        return;
      }
      openedRef.current = true;
      applyRequest(parsed.request);
      setOpened(true);
      const url = safeOpenUrl(parsed.origin, parsed.request.mode);
      if (url === null) {
        closePendingPopup();
        setError(text(ko, "The controller destination is not a valid HTTPS URL.", "컨트롤러 대상이 올바른 HTTPS URL이 아닙니다."));
        retryRef.current = () => { void refreshStatus(active.requestId); };
        return;
      }
      const popup = popupRef.current;
      let navigated = false;
      if (popup !== null) {
        try {
          popup.location.replace(url.href);
          navigated = true;
        } catch {
          closePendingPopup();
        }
      }
      if (navigated) {
        popupRef.current = null;
      }
      if (!navigated) {
        try {
          const other = window.open(url.href, "_blank", "noopener,noreferrer");
          navigated = other !== null;
        } catch {
          navigated = false;
        }
      }
      setHandoffNote(navigated ? "opened" : "blocked");
      setError(null);
      retryRef.current = null;
    } catch (caught) {
      closePendingPopup();
      if (!isCurrent()) return;
      setError(describeError(caught, ko));
      retryRef.current = () => { void refreshStatus(active.requestId); };
    } finally {
      if (isCurrent()) setBusyState(null);
    }
  }

  useEffect(() => {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    clearTimers();
    requestRef.current = null;
    openedRef.current = false;
    retryRef.current = null;
    setList(null);
    setListMode("loading");
    setRequest(null);
    setOpened(false);
    setHandoffNote(null);
    setConfirm(null);
    setError(null);
    setNow(Date.now());
    setBusyState(null);
    void loadList(true);
    return () => {
      seqRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
      clearTimers();
      const pendingPopup = popupRef.current;
      popupRef.current = null;
      closePopupWindow(pendingPopup);
      const active = requestRef.current;
      if (active !== null && !openedRef.current && (active.state === "pending" || active.state === "approved")) {
        try {
          void api("connection.cancel", { requestId: active.requestId }).catch(() => undefined);
        } catch {
          // Best-effort cancellation; the server enforces expiry and policy.
        }
      }
      requestRef.current = null;
    };
    // Loads only when the device, scope, API, target mode, or applied version changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowId, scopeRevision, api, rowGeneration, terminalOnly]);

  const pollableRequest = request !== null && !opened && (request.state === "pending" || request.state === "approved") &&
    busy === null && error === null;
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
    // A new request object schedules the next status check for pending or unconsumed approved requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollableRequest, request, busy, error, api, scopeRevision]);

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
  const activePreOpen = request !== null && !opened && (request.state === "pending" || request.state === "approved");
  const activeKey: TargetKey | null = confirm?.spec.key ??
    (activePreOpen && request !== null ? targetKeyForRequest(request) : null);
  const targetSpecs = terminalOnly ? TARGETS.filter(spec => spec.key === "cli") : TARGETS;
  const targetRows = targetSpecs.map(spec => {
    const availability = targetReason(spec, list, listMode, rowId, rowGeneration, canTerminal, ko);
    const blocked = activePreOpen
      ? text(ko, "Finish or cancel the current request first.", "현재 요청을 완료하거나 취소한 뒤 다시 시도하세요.")
      : busy !== null
        ? text(ko, "A request is in progress.", "요청을 처리하는 중입니다.")
        : null;
    return { spec, reason: blocked ?? availability };
  });

  const requestToneValue = request === null ? "idle" : requestTone(request, opened);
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
              disabled={busy !== null} onClick={() => { setConfirm(null); }}>
              {text(ko, "Back", "뒤로")}
            </button>
          </div>
        </div>
      )}

      {request !== null && (
        <div className="rc-connection__card" data-tone={requestToneValue} data-testid="connection-request"
          role="status" aria-live="polite">
          <div className="rc-connection__request-head">
            <span className="rc-connection__dot" aria-hidden="true" />
            <strong>{requestStateLabel(request, ko)}</strong>
          </div>
          <p className="rc-connection__copy">{requestStateDescription(request, opened, ko)}</p>
          {expired && request.state === "approved" && (
            <p className="rc-connection__reason" data-testid="connection-expired">
              {text(
                ko,
                "This access request has expired. Opening the controller is disabled; refresh the status before trying again.",
                "이 접근 요청이 만료되었습니다. 컨트롤러 열기가 비활성화되었습니다. 다시 시도하기 전에 상태를 새로 고치세요.",
              )}
            </p>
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
          {handoffNote === "opened" && (
            <p className="rc-connection__handoff" data-testid="connection-handoff-opened">
              {text(
                ko,
                "The controller was opened in a new tab. Opening the controller is not a remote connection; the local host confirms access independently.",
                "새 탭에서 컨트롤러를 열었습니다. 컨트롤러 열기는 원격 연결이 아니며 로컬 호스트가 접근을 독립적으로 확인합니다.",
              )}
            </p>
          )}
          {handoffNote === "blocked" && (
            <p className="rc-connection__handoff" data-state="blocked" data-testid="connection-handoff-blocked">
              {text(
                ko,
                "The one-time handoff was issued, but the browser blocked the new tab. Allow pop-ups for this site and request access again.",
                "일회용 인계가 발급되었지만 브라우저가 새 탭을 차단했습니다. 이 사이트의 팝업을 허용한 뒤 다시 요청하세요.",
              )}
            </p>
          )}
          {!opened && (request.state === "pending" || request.state === "approved") && (
            <div className="rc-connection__actions">
              {request.state === "approved" && (
                <button type="button" className="rc-connection__primary" data-testid="connection-open"
                  disabled={busy !== null || expired || error !== null || !isReadyToOpen(request)}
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
        </div>
      )}
    </section>
  );
}
