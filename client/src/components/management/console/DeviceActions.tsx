import { useEffect, useId, useRef, useState } from "react";
import { IconRefresh, IconWarn } from "../../Icons.tsx";
import type { DeviceRow, ManagementSession } from "../contracts.ts";
import { ConnectionPanel } from "./ConnectionPanel.tsx";
import { ConsoleError, useConsoleApi } from "./consoleApi.tsx";
import "./deviceActions.css";

export type DeviceActionsProps = {
  readonly session: ManagementSession;
  readonly row: DeviceRow;
  readonly ko: boolean;
  readonly admin: boolean;
};

type WatchState = "waiting" | "received" | "cancelled" | "expired" | "interrupted";
type JobStatus = "idle" | "pending" | "confirmed" | "failed";

type WatchView = {
  readonly operationId: string;
  readonly state: WatchState;
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly finishedAt: string | null;
  readonly sequence: number | null;
  readonly canCancel: boolean;
};

type AttemptView = {
  readonly attempt: number;
  readonly state: string;
  readonly sequence: number;
  readonly claimedAt: string;
  readonly startedAt: string | null;
  readonly expiresAt: string;
};

type JobSnapshot = {
  readonly deviceId: string;
  readonly editVersion: string | null;
  readonly generation: number;
  readonly revision: string;
  readonly status: JobStatus;
  readonly watch: WatchView | null;
  readonly attempts: readonly AttemptView[];
  readonly retryable: boolean;
  readonly retryOf: string | null;
  readonly enrolled: boolean;
  readonly preflight: Readonly<Record<string, unknown>> | null;
  readonly preflightFresh: boolean;
  readonly preflightSource: "report" | null;
  readonly asOf: string;
};

type ActionKind = "start" | "cancel" | "retry";
type UiError = { readonly kind: "read" | "action"; readonly status: number; readonly code: string; readonly message: string };
type LastAttempt = { readonly kind: ActionKind; readonly payload: Record<string, unknown> };
type EditVersionGate =
  | { readonly ok: true; readonly editVersion: string }
  | { readonly ok: false; readonly code: "stale-assignment" | "missing-edit-version"; readonly message: string };
type FailureReason =
  | "missing-fresh-evidence"
  | "unconfirmed"
  | "cancelled"
  | "expired"
  | "interrupted"
  | "generic";

const WATCH_STATES: readonly WatchState[] = ["waiting", "received", "cancelled", "expired", "interrupted"];
const PREFLIGHT_FIELDS = [
  "arch", "space", "requiredMiB", "install", "service", "tray", "session", "screen", "input", "capture", "capturePath",
] as const;
const PREFLIGHT_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  arch: ["Architecture", "아키텍처"],
  space: ["Free space", "여유 공간"],
  requiredMiB: ["Required space (MiB)", "필요 공간(MiB)"],
  install: ["Installation", "설치"],
  service: ["Service", "서비스"],
  tray: ["Tray", "트레이"],
  session: ["Session", "세션"],
  screen: ["Screen capture", "화면 캡처"],
  input: ["Input control", "입력 제어"],
  capture: ["Capture", "캡처"],
  capturePath: ["Capture path", "캡처 경로"],
};
const OPERATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const EDIT_VERSION = /^[0-9a-f]{64}$/;
const ATTEMPT_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  leased: ["Leased", "임대됨"],
  started: ["Started", "시작됨"],
  expired: ["Expired", "만료됨"],
  closed: ["Closed", "종료됨"],
  checking: ["Checking", "확인 중"],
  received: ["Received", "수신됨"],
};

function text(ko: boolean, en: string, kr: string): string {
  return ko ? kr : en;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEditVersion(value: unknown): value is string {
  return typeof value === "string" && EDIT_VERSION.test(value);
}

function readEditVersion(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const candidate = value.editVersion;
  return isEditVersion(candidate) ? candidate : null;
}

function isWatch(value: unknown): value is WatchView {
  if (!isRecord(value)) return false;
  return typeof value.operationId === "string" &&
    typeof value.state === "string" && (WATCH_STATES as readonly string[]).includes(value.state) &&
    typeof value.startedAt === "string" &&
    typeof value.expiresAt === "string" &&
    (value.finishedAt === null || typeof value.finishedAt === "string") &&
    (value.sequence === null || typeof value.sequence === "number") &&
    typeof value.canCancel === "boolean";
}

function isAttempt(value: unknown): value is AttemptView {
  if (!isRecord(value)) return false;
  return typeof value.attempt === "number" &&
    typeof value.state === "string" &&
    typeof value.sequence === "number" &&
    typeof value.claimedAt === "string" &&
    (value.startedAt === null || typeof value.startedAt === "string") &&
    typeof value.expiresAt === "string";
}

// Normalizes the jobs snapshot from the console API. Core watch fields are
// required; optional evidence fields fall back without inventing watch state.
function normalizeSnapshot(value: unknown, expectedDeviceId: string): JobSnapshot | null {
  if (!isRecord(value) || value.deviceId !== expectedDeviceId) return null;
  const status = value.status;
  if (status !== "idle" && status !== "pending" && status !== "confirmed" && status !== "failed") return null;
  const generation = value.generation;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) return null;
  const revision = value.revision;
  if (typeof revision !== "string" || revision.length === 0) return null;
  const editVersion = isEditVersion(value.editVersion) ? value.editVersion : null;
  const watchValue = value.watch;
  const watch = watchValue === undefined || watchValue === null
    ? null
    : isWatch(watchValue) ? watchValue : undefined;
  if (watch === undefined) return null;
  const attemptsValue = value.attempts;
  const attempts: readonly AttemptView[] = Array.isArray(attemptsValue) && attemptsValue.every(isAttempt)
    ? attemptsValue
    : [];
  const preflight = isRecord(value.preflight) ? value.preflight : null;
  const preflightSource: "report" | null = value.preflightSource === "report" || preflight !== null
    ? "report"
    : null;
  const retryable = value.retryable;
  const retryOf = value.retryOf;
  const enrolled = value.enrolled;
  const preflightFresh = value.preflightFresh;
  const asOf = value.asOf;
  return {
    deviceId: expectedDeviceId,
    editVersion,
    generation,
    revision,
    status,
    watch,
    attempts,
    retryable: typeof retryable === "boolean" ? retryable : status === "failed",
    retryOf: typeof retryOf === "string" ? retryOf : null,
    enrolled: typeof enrolled === "boolean" ? enrolled : true,
    preflight,
    preflightFresh: typeof preflightFresh === "boolean" ? preflightFresh : false,
    preflightSource,
    asOf: typeof asOf === "string" ? asOf : "",
  };
}

function hasFreshEvidence(snapshot: JobSnapshot): boolean {
  return snapshot.preflight !== null && snapshot.preflightSource === "report" && snapshot.preflightFresh;
}

function effectiveStatus(snapshot: JobSnapshot): JobStatus {
  if (snapshot.status === "confirmed" && !hasFreshEvidence(snapshot)) return "failed";
  return snapshot.status;
}

function failureReason(snapshot: JobSnapshot): FailureReason {
  const watch = snapshot.watch;
  if (watch?.state === "cancelled") return "cancelled";
  if (watch?.state === "expired") return "expired";
  if (watch?.state === "interrupted") return "interrupted";
  if (snapshot.status === "confirmed" || watch?.state === "received") {
    return hasFreshEvidence(snapshot) ? "unconfirmed" : "missing-fresh-evidence";
  }
  return "generic";
}

function resolveEditVersionGate(
  snapshot: JobSnapshot,
  rowEditVersion: string | null,
  ko: boolean,
): EditVersionGate {
  if (!isEditVersion(rowEditVersion)) {
    return {
      ok: false,
      code: "missing-edit-version",
      message: text(
        ko,
        "The device's assignment edit version is unavailable. Refresh the device details before requesting a fresh preflight.",
        "기기 할당 편집 버전을 사용할 수 없습니다. 새 사전 점검을 요청하기 전에 기기 정보를 새로 고치세요.",
      ),
    };
  }
  const snapshotEditVersion = snapshot.editVersion;
  if (!isEditVersion(snapshotEditVersion)) {
    return {
      ok: false,
      code: "missing-edit-version",
      message: text(
        ko,
        "The recheck status is missing a valid edit version. Refresh status before requesting a fresh preflight.",
        "재확인 상태에 올바른 편집 버전이 없습니다. 새 사전 점검을 요청하기 전에 상태를 새로 고치세요.",
      ),
    };
  }
  if (snapshotEditVersion !== rowEditVersion) {
    return {
      ok: false,
      code: "stale-assignment",
      message: text(
        ko,
        "Stale assignment: this device's edit version changed. Refresh status before requesting a fresh preflight.",
        "기기 할당이 오래되었습니다: 기기의 편집 버전이 변경되었습니다. 새 사전 점검을 요청하기 전에 상태를 새로 고치세요.",
      ),
    };
  }
  return { ok: true, editVersion: snapshotEditVersion };
}

function isStaleConflictCode(code: string): boolean {
  const lower = code.toLowerCase();
  return lower.includes("stale") || lower.includes("version") || lower.includes("assignment");
}

function errorMessage(ko: boolean, status: number, code: string): string {
  if (code === "invalid-response") {
    return text(ko, "The server returned an unexpected recheck status.", "서버가 예상하지 못한 재확인 상태를 반환했습니다.");
  }
  if (code === "network" || (status === 0 && code !== "unexpected")) {
    return text(ko, "Could not reach the server. Check the connection and try again.", "서버에 연결하지 못했습니다. 연결을 확인한 뒤 다시 시도하세요.");
  }
  if (status === 400) return text(ko, "The request was rejected because its contents were invalid.", "요청 내용이 올바르지 않아 거부되었습니다.");
  if (status === 401) return text(ko, "Your session has expired. Sign in again.", "세션이 만료되었습니다. 다시 로그인하세요.");
  if (status === 403) return text(ko, "Administrator permission is required, or your access changed.", "관리자 권한이 필요하거나 접근 권한이 변경되었습니다.");
  if (status === 404) {
    return text(
      ko,
      "No enrolled identity was found for this device in your scope, or report rechecks are unavailable.",
      "이 범위에서 기기의 등록된 식별자를 찾을 수 없거나 보고 재확인을 사용할 수 없습니다.",
    );
  }
  if (status === 409 || status === 412) {
    if (isStaleConflictCode(code)) {
      return text(
        ko,
        "Stale assignment: the device's edit version changed on the server. Refresh status and the device details before trying again.",
        "기기 할당이 오래되었습니다: 서버의 기기 편집 버전이 변경되었습니다. 상태와 기기 정보를 새로 고친 뒤 다시 시도하세요.",
      );
    }
    return text(
      ko,
      "The device or watch state changed. Refresh the status before trying again.",
      "기기 또는 감시 상태가 바뀌었습니다. 상태를 새로 고친 뒤 다시 시도하세요.",
    );
  }
  if (status === 503) return text(ko, "The server is temporarily unavailable.", "서버를 일시적으로 사용할 수 없습니다.");
  return status > 0
    ? text(ko, `Request failed (${status}: ${code}).`, `요청에 실패했습니다 (${status}: ${code}).`)
    : text(ko, "The request failed. Try again.", "요청에 실패했습니다. 다시 시도하세요.");
}

function describeError(error: unknown, kind: "read" | "action", ko: boolean): UiError {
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
  return { kind, status, code, message: errorMessage(ko, status, code) };
}

function formatTimestamp(value: string | null | undefined, ko: boolean): string {
  if (!value) return "—";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return value;
  try {
    return new Intl.DateTimeFormat(ko ? "ko-KR" : "en-US", {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
    }).format(new Date(ms));
  } catch {
    return value;
  }
}

function newOperationId(): string | null {
  try {
    const candidate = globalThis.crypto?.randomUUID?.();
    return typeof candidate === "string" && OPERATION_ID.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

function statusTone(snapshot: JobSnapshot): "idle" | "pending" | "ok" | "failed" {
  const status = effectiveStatus(snapshot);
  if (status === "pending") return "pending";
  if (status === "confirmed") return "ok";
  if (status === "failed") return "failed";
  return "idle";
}

function statusLabel(snapshot: JobSnapshot, ko: boolean): string {
  const status = effectiveStatus(snapshot);
  if (status === "idle") return text(ko, "No active recheck", "진행 중인 재확인 없음");
  if (status === "pending") return text(ko, "Waiting for the next report", "다음 보고 대기 중");
  if (status === "confirmed") return text(ko, "Report confirmed", "보고 확인됨");
  switch (failureReason(snapshot)) {
    case "cancelled":
      return text(ko, "Cancelled", "취소됨");
    case "expired":
      return text(ko, "Expired without a report", "보고 없이 만료됨");
    case "interrupted":
      return text(ko, "Interrupted", "중단됨");
    case "missing-fresh-evidence":
      return text(ko, "Fresh preflight not confirmed", "새 사전 점검 미확인");
    case "unconfirmed":
      return text(ko, "Recheck not confirmed", "재확인 미확인");
    default:
      return text(ko, "Recheck failed", "재확인 실패");
  }
}

function failureDescription(snapshot: JobSnapshot, ko: boolean): string {
  const watch = snapshot.watch;
  switch (failureReason(snapshot)) {
    case "missing-fresh-evidence":
      if (watch !== null) {
        return text(
          ko,
          `Report sequence ${watch.sequence ?? "—"} was accepted at ${formatTimestamp(watch.finishedAt, ko)}, but it did not include fresh preflight evidence, so this recheck is not confirmed.`,
          `보고 시퀀스 ${watch.sequence ?? "—"}이(가) ${formatTimestamp(watch.finishedAt, ko)}에 수락되었지만 새 사전 점검 근거가 없어 이 재확인은 확인되지 않았습니다.`,
        );
      }
      return text(
        ko,
        "Fresh preflight evidence was not received, so this recheck is not confirmed.",
        "새 사전 점검 근거를 받지 못해 이 재확인은 확인되지 않았습니다.",
      );
    case "cancelled":
      return text(
        ko,
        `Cancelled at ${formatTimestamp(watch?.finishedAt, ko)} by the administrator who started it.`,
        `감시를 시작한 관리자가 ${formatTimestamp(watch?.finishedAt, ko)}에 취소했습니다.`,
      );
    case "expired":
      return text(
        ko,
        `No new report arrived before the watch expired at ${formatTimestamp(watch?.expiresAt, ko)}.`,
        `${formatTimestamp(watch?.expiresAt, ko)}에 감시가 만료될 때까지 새 보고가 도착하지 않았습니다.`,
      );
    case "interrupted":
      return text(
        ko,
        `Interrupted at ${formatTimestamp(watch?.finishedAt, ko)} because report collection was suspended.`,
        `보고 수집이 중지되어 ${formatTimestamp(watch?.finishedAt, ko)}에 중단되었습니다.`,
      );
    case "unconfirmed":
      return text(
        ko,
        "A report was accepted, but it did not confirm fresh preflight evidence. Request a fresh preflight again.",
        "보고가 수락되었지만 새 사전 점검 근거를 확인하지 못했습니다. 새 사전 점검을 다시 요청하세요.",
      );
    default:
      return text(
        ko,
        "The recheck failed before fresh preflight evidence was confirmed. Request a fresh preflight again or refresh status.",
        "새 사전 점검 근거가 확인되기 전에 재확인에 실패했습니다. 새 사전 점검을 다시 요청하거나 상태를 새로 고치세요.",
      );
  }
}

function statusDescription(snapshot: JobSnapshot, ko: boolean): string {
  const status = effectiveStatus(snapshot);
  const watch = snapshot.watch;
  if (status === "failed") return failureDescription(snapshot, ko);
  if (status === "idle") {
    return text(
      ko,
      "No active report watch. Requesting a fresh preflight waits for the device's next accepted report.",
      "활성 보고 감시가 없습니다. 새 사전 점검을 요청하면 기기의 다음 수락 보고를 기다립니다.",
    );
  }
  if (status === "pending") {
    if (watch === null) {
      return text(ko, "Waiting for the device's next accepted report.", "기기의 다음 수락 보고를 기다리는 중입니다.");
    }
    if (watch.state === "waiting") {
      return text(
        ko,
        `Started ${formatTimestamp(watch.startedAt, ko)}. Expires ${formatTimestamp(watch.expiresAt, ko)}. Waiting for the next accepted report with a fresh preflight.`,
        `${formatTimestamp(watch.startedAt, ko)}에 시작되었습니다. ${formatTimestamp(watch.expiresAt, ko)}에 만료됩니다. 새 사전 점검이 포함된 다음 수락 보고를 기다리는 중입니다.`,
      );
    }
    if (watch.state === "received") {
      return text(
        ko,
        `Report sequence ${watch.sequence ?? "—"} was accepted at ${formatTimestamp(watch.finishedAt, ko)}. Waiting for fresh preflight confirmation.`,
        `보고 시퀀스 ${watch.sequence ?? "—"}이(가) ${formatTimestamp(watch.finishedAt, ko)}에 수락되었습니다. 새 사전 점검 확인을 기다리는 중입니다.`,
      );
    }
    if (watch.state === "interrupted") {
      return text(ko, "Report collection was interrupted. Refresh status for the latest state.", "보고 수집이 중단되었습니다. 최신 상태를 확인하려면 새로 고치세요.");
    }
    return text(ko, "Waiting for the device's next accepted report.", "기기의 다음 수락 보고를 기다리는 중입니다.");
  }
  if (watch !== null) {
    return text(
      ko,
      `Report sequence ${watch.sequence ?? "—"} was accepted at ${formatTimestamp(watch.finishedAt, ko)} with fresh preflight evidence.`,
      `보고 시퀀스 ${watch.sequence ?? "—"}이(가) ${formatTimestamp(watch.finishedAt, ko)}에 새 사전 점검 근거와 함께 수락되었습니다.`,
    );
  }
  return text(ko, "Fresh preflight evidence was received with the accepted report.", "수락된 보고와 함께 새 사전 점검 근거를 받았습니다.");
}

export function DeviceActions({ session, row, ko, admin }: DeviceActionsProps) {
  const api = useConsoleApi();
  const recheckTitleId = useId();
  const captionId = useId();
  const supported = admin && session.reportWatchAuditSupported === true;
  const rowId = row.id;
  const rowEditVersion = readEditVersion(row);
  const scopeRevision = session.scopeRevision;

  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<ActionKind | null>(null);
  const [error, setError] = useState<UiError | null>(null);

  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const lastAttemptRef = useRef<LastAttempt | null>(null);

  function beginRequest() {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = ++seqRef.current;
    const isCurrent = () => seq === seqRef.current && !controller.signal.aborted;
    return { controller, isCurrent };
  }

  async function load(showSpinner: boolean) {
    if (!supported) return;
    const { controller, isCurrent } = beginRequest();
    if (showSpinner) setLoading(true);
    try {
      const raw = await api<unknown>("jobs.read", { deviceId: rowId }, controller.signal);
      if (!isCurrent()) return;
      const next = normalizeSnapshot(raw, rowId);
      if (next === null) {
        setError(describeError({ status: 0, code: "invalid-response" }, "read", ko));
        return;
      }
      setSnapshot(next);
      setError(null);
      lastAttemptRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      setError(describeError(caught, "read", ko));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }

  async function runAction(kind: ActionKind, payload: Record<string, unknown>) {
    if (!supported) return;
    const { controller, isCurrent } = beginRequest();
    lastAttemptRef.current = { kind, payload };
    setBusy(kind);
    setError(null);
    try {
      const raw = await api<unknown>(`jobs.${kind}`, payload, controller.signal);
      if (!isCurrent()) return;
      const next = normalizeSnapshot(raw, rowId);
      if (next === null) {
        setError(describeError({ status: 0, code: "invalid-response" }, "action", ko));
        return;
      }
      setSnapshot(next);
      setError(null);
      lastAttemptRef.current = null;
    } catch (caught) {
      if (!isCurrent()) return;
      setError(describeError(caught, "action", ko));
    } finally {
      if (isCurrent()) setBusy(null);
    }
  }

  useEffect(() => {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    lastAttemptRef.current = null;
    setSnapshot(null);
    setError(null);
    setBusy(null);
    setLoading(false);
    if (!supported) return;
    void load(true);
    return () => {
      seqRef.current += 1;
      controllerRef.current?.abort();
      controllerRef.current = null;
    };
    // Loads only when the selected row, session scope, support, or API changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowId, scopeRevision, supported, api]);

  const waiting = supported && snapshot?.status === "pending";
  useEffect(() => {
    if (!waiting || busy !== null || error !== null) return;
    const timer = window.setTimeout(() => {
      void load(false);
    }, 5000);
    return () => window.clearTimeout(timer);
    // A new asOf or watch operation reschedules the next status check.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waiting, busy, error, snapshot?.asOf, snapshot?.watch?.operationId, api, rowId]);

  function primaryClick() {
    if (!snapshot || !supported || !admin || busy !== null || !snapshot.enrolled) return;
    const status = effectiveStatus(snapshot);
    if (status === "pending") return;
    const gate = resolveEditVersionGate(snapshot, rowEditVersion, ko);
    if (!gate.ok) return;
    const operationId = newOperationId();
    if (operationId === null) {
      setError({
        kind: "action",
        status: 0,
        code: "unexpected",
        message: text(ko, "A secure operation ID could not be created.", "보안 작업 ID를 만들 수 없습니다."),
      });
      return;
    }
    if (status === "failed" && snapshot.retryable && snapshot.watch !== null) {
      void runAction("retry", {
        deviceId: rowId,
        generation: snapshot.generation,
        revision: snapshot.revision,
        editVersion: gate.editVersion,
        operationId,
        parentOperationId: snapshot.watch.operationId,
      });
      return;
    }
    void runAction("start", {
      deviceId: rowId,
      generation: snapshot.generation,
      revision: snapshot.revision,
      editVersion: gate.editVersion,
      operationId,
    });
  }

  function cancelClick() {
    if (!snapshot?.watch || busy !== null || !supported || !admin) return;
    void runAction("cancel", {
      deviceId: rowId,
      generation: snapshot.generation,
      revision: snapshot.revision,
      operationId: snapshot.watch.operationId,
    });
  }

  function retryLast() {
    const last = lastAttemptRef.current;
    if (last === null) {
      void load(true);
      return;
    }
    if (last.kind === "cancel") {
      void runAction(last.kind, last.payload);
      return;
    }
    if (snapshot === null) {
      void load(true);
      return;
    }
    const gate = resolveEditVersionGate(snapshot, rowEditVersion, ko);
    if (!gate.ok) {
      setError({ kind: "action", status: 0, code: gate.code, message: gate.message });
      return;
    }
    void runAction(last.kind, { ...last.payload, editVersion: gate.editVersion });
  }

  const effective = snapshot === null ? null : effectiveStatus(snapshot);
  const editGate = snapshot === null ? null : resolveEditVersionGate(snapshot, rowEditVersion, ko);

  const primaryDisabledReason = !admin
    ? text(ko, "Administrator access is required", "관리자 권한이 필요합니다")
    : !supported
      ? text(ko, "Report rechecks are not supported in this session", "이 세션에서는 보고 재확인을 지원하지 않습니다")
      : snapshot === null
        ? text(ko, "Recheck status is not loaded yet", "재확인 상태가 아직 로드되지 않았습니다")
        : !snapshot.enrolled
          ? text(ko, "No active enrolled identity", "활성 등록 식별자가 없습니다")
          : busy !== null
            ? text(ko, "A request is in progress", "요청을 처리하는 중입니다")
            : effective === "pending"
              ? text(ko, "Waiting for the device's next report", "기기의 다음 보고를 기다리는 중입니다")
              : editGate !== null && !editGate.ok
                ? editGate.message
                : undefined;

  const primaryDisabled = primaryDisabledReason !== undefined;
  const primaryLabel = effective === "pending"
    ? text(ko, "Waiting for report…", "보고 대기 중…")
    : text(ko, "Request fresh preflight", "사전 점검 다시 요청");
  const editGateNotice = snapshot !== null && admin && supported && snapshot.enrolled &&
    effective !== "pending" && editGate !== null && !editGate.ok
    ? editGate
    : null;
  const preflight = snapshot !== null && snapshot.preflight !== null && snapshot.preflightSource === "report"
    ? snapshot.preflight
    : null;
  const preflightRows = preflight === null
    ? []
    : PREFLIGHT_FIELDS.flatMap(field => {
        const evidence: Readonly<Record<string, unknown>> = preflight;
        if (!Object.hasOwn(evidence, field)) return [];
        const value = evidence[field];
        if (typeof value !== "string" && typeof value !== "number") return [];
        const labels = PREFLIGHT_LABELS[field];
        return labels === undefined ? [] : [{ field, label: ko ? labels[1] : labels[0], value }];
      });

  return (
    <section className="rc-device-actions" aria-labelledby={recheckTitleId} data-testid="device-actions"
      lang={ko ? "ko" : "en"}>
      <header className="rc-device-actions__head">
        <h3 className="rc-device-actions__title" id={recheckTitleId}>
          {text(ko, "Report recheck", "보고 재확인")}
        </h3>
        <button type="button" className="rc-device-actions__refresh" data-testid="device-actions-refresh"
          onClick={() => { void load(true); }} disabled={!supported || busy !== null || loading}
          aria-label={text(ko, "Refresh recheck status", "재확인 상태 새로고침")}
          title={text(ko, "Refresh recheck status", "재확인 상태 새로고침")}>
          <IconRefresh size={15} />
          <span>{text(ko, "Refresh", "새로고침")}</span>
        </button>
      </header>

      {!admin ? (
        <p className="rc-device-actions__notice" role="status" data-testid="device-actions-admin-required">
          {text(ko, "Administrator access is required to run a report recheck.", "보고 재확인은 관리자 권한이 필요합니다.")}
        </p>
      ) : !supported ? (
        <p className="rc-device-actions__notice" role="status" data-testid="device-actions-unsupported">
          {text(ko, "Report rechecks are not supported in this session.", "이 세션에서는 보고 재확인을 지원하지 않습니다.")}
        </p>
      ) : null}

      {loading && snapshot === null && (
        <p className="rc-device-actions__muted" role="status" data-testid="device-actions-loading">
          {text(ko, "Loading recheck status…", "재확인 상태 불러오는 중…")}
        </p>
      )}

      {error !== null && (
        <div className="rc-device-actions__error" role="alert" data-testid="device-actions-error">
          <IconWarn size={16} />
          <div className="rc-device-actions__error-body">
            <p>{error.message}</p>
            <div className="rc-device-actions__error-actions">
              <button type="button" data-testid="device-actions-error-retry" disabled={busy !== null}
                onClick={() => { if (error.kind === "read") void load(true); else retryLast(); }}>
                {text(ko, "Try again", "다시 시도")}
              </button>
              <button type="button" data-testid="device-actions-error-refresh" disabled={busy !== null || !supported}
                onClick={() => { void load(true); }}>
                {text(ko, "Refresh status", "상태 새로고침")}
              </button>
            </div>
          </div>
        </div>
      )}

      {snapshot !== null && (
        <>
          <div className="rc-device-actions__status" data-tone={statusTone(snapshot)} data-testid="device-actions-status"
            role="status" aria-live="polite">
            <span className="rc-device-actions__dot" aria-hidden="true" />
            <div className="rc-device-actions__status-body">
              <strong>{statusLabel(snapshot, ko)}</strong>
              <p>{statusDescription(snapshot, ko)}</p>
            </div>
          </div>

          {snapshot.enrolled === false && (
            <p className="rc-device-actions__notice" role="status" data-testid="device-actions-no-identity">
              {text(
                ko,
                "No active enrolled identity is bound to this device generation, so a report recheck cannot be started.",
                "이 기기 세대에 활성 등록 식별자가 없어 보고 재확인을 시작할 수 없습니다.",
              )}
            </p>
          )}

          {editGateNotice !== null && (
            <p className="rc-device-actions__notice" role="status"
              data-testid={editGateNotice.code === "stale-assignment"
                ? "device-actions-stale-assignment"
                : "device-actions-edit-version-missing"}>
              {editGateNotice.message}
            </p>
          )}
        </>
      )}

      <div className="rc-device-actions__controls">
        <button type="button" className="rc-device-actions__primary" data-testid="device-actions-primary"
          disabled={primaryDisabled} title={primaryDisabledReason} aria-describedby={captionId}
          aria-busy={busy === "start" || busy === "retry"} onClick={primaryClick}>
          {busy === "start"
            ? text(ko, "Starting…", "시작 중…")
            : busy === "retry"
              ? text(ko, "Retrying…", "재시도 중…")
              : primaryLabel}
        </button>
        <p className="rc-device-actions__caption" id={captionId} data-testid="device-actions-caption">
          {text(
            ko,
            "Starts a report watch and waits for the device's next actual preflight report. It does not run a live command.",
            "보고 감시를 시작해 기기의 다음 실제 사전 점검 보고를 기다립니다. 실시간 명령을 실행하지 않습니다.",
          )}
        </p>
        {snapshot !== null && snapshot.status === "pending" && snapshot.watch !== null && snapshot.watch.canCancel && (
          <button type="button" className="rc-device-actions__secondary" data-testid="device-actions-cancel"
            disabled={busy !== null || !supported || !admin} onClick={cancelClick}>
            {busy === "cancel" ? text(ko, "Cancelling…", "취소 중…") : text(ko, "Cancel wait", "대기 취소")}
          </button>
        )}
        {snapshot !== null && snapshot.status === "pending" && snapshot.watch !== null && !snapshot.watch.canCancel && (
          <p className="rc-device-actions__muted" role="note">
            {text(ko, "Only the administrator who started this watch can cancel it.", "이 감시를 시작한 관리자만 취소할 수 있습니다.")}
          </p>
        )}
      </div>

      {admin && session.permissions.organization && (
        <ConnectionPanel session={session} row={row} ko={ko} admin={admin} />
      )}

      {snapshot !== null && preflight !== null && (
        <details className="rc-device-actions__details rc-device-actions__evidence" data-testid="device-actions-preflight">
          <summary>
            <span>{text(ko, "Reported preflight evidence", "보고된 사전 점검 근거")}</span>
            <span className="rc-device-actions__badge" data-fresh={snapshot.preflightFresh ? "true" : "false"}>
              {snapshot.preflightFresh ? text(ko, "Fresh", "최신") : text(ko, "Not fresh", "최신 아님")}
            </span>
          </summary>
          <div className="rc-device-actions__details-body">
            <p className="rc-device-actions__evidence-fresh" data-fresh={hasFreshEvidence(snapshot) ? "true" : "false"}>
              {hasFreshEvidence(snapshot) && effective === "confirmed"
                ? text(ko, "Received with the report that confirmed this watch.", "이 감시를 확인한 보고와 함께 수신되었습니다.")
                : snapshot.preflightFresh
                  ? text(ko, "Fresh evidence is present, but this recheck is not confirmed.", "새 근거가 있지만 이 재확인은 확인되지 않았습니다.")
                  : text(ko, "Reported, but not fresh enough to confirm this watch.", "보고되었지만 이 감시를 확인할 만큼 최신은 아닙니다.")}
            </p>
            <p className="rc-device-actions__muted">
              {text(
                ko,
                "From the device's accepted report, not a live preflight preview.",
                "기기가 수락한 보고에서 가져온 근거이며 실시간 사전 점검 미리보기가 아닙니다.",
              )}
            </p>
            <p className="rc-device-actions__muted">
              {text(ko, "Received at", "수신 시각")}:{" "}
              {typeof preflight.receivedAt === "string"
                ? <time dateTime={preflight.receivedAt}>{formatTimestamp(preflight.receivedAt, ko)}</time>
                : "—"}
            </p>
            {preflightRows.length > 0 && (
              <dl className="rc-device-actions__facts">
                {preflightRows.map(item => (
                  <div key={item.field}>
                    <dt>{item.label}</dt>
                    <dd>{String(item.value)}</dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </details>
      )}

      {snapshot !== null && (
        <details className="rc-device-actions__details" data-testid="device-actions-details">
          <summary>
            <span>{text(ko, "Watch details and instructions", "감시 세부 정보 및 안내")}</span>
            {snapshot.attempts.length > 0 && (
              <span className="rc-device-actions__badge">
                {text(ko, `${snapshot.attempts.length} attempts`, `시도 ${snapshot.attempts.length}회`)}
              </span>
            )}
          </summary>
          <div className="rc-device-actions__details-body">
            <p className="rc-device-actions__muted">
              {text(
                ko,
                "A recheck starts a report watch and waits for the device's next accepted report with a fresh preflight. It does not run a live preflight or remote command. Only the administrator who started a watch can cancel it.",
                "재확인은 보고 감시를 시작하고 새 사전 점검이 포함된 기기의 다음 수락 보고를 기다립니다. 실시간 사전 점검이나 원격 명령을 실행하지 않습니다. 감시를 시작한 관리자만 취소할 수 있습니다.",
              )}
            </p>
            <dl className="rc-device-actions__facts">
              <div>
                <dt>{text(ko, "Enrolled identity", "등록 식별자")}</dt>
                <dd>{snapshot.enrolled ? text(ko, "Active", "활성") : text(ko, "None for this generation", "이 세대에 없음")}</dd>
              </div>
              <div>
                <dt>{text(ko, "Generation", "세대")}</dt>
                <dd>{snapshot.generation}</dd>
              </div>
              <div>
                <dt>{text(ko, "Assignment edit version", "할당 편집 버전")}</dt>
                <dd><code>{snapshot.editVersion ?? "—"}</code></dd>
              </div>
              <div>
                <dt>{text(ko, "Watch operation", "감시 작업")}</dt>
                <dd>{snapshot.watch === null ? "—" : <code>{snapshot.watch.operationId}</code>}</dd>
              </div>
              {snapshot.retryOf !== null && (
                <div>
                  <dt>{text(ko, "Retry of", "다음의 재시도")}</dt>
                  <dd><code>{snapshot.retryOf}</code></dd>
                </div>
              )}
              {snapshot.watch !== null && (
                <>
                  <div>
                    <dt>{text(ko, "Started", "시작")}</dt>
                    <dd><time dateTime={snapshot.watch.startedAt}>{formatTimestamp(snapshot.watch.startedAt, ko)}</time></dd>
                  </div>
                  <div>
                    <dt>{text(ko, "Expires", "만료")}</dt>
                    <dd><time dateTime={snapshot.watch.expiresAt}>{formatTimestamp(snapshot.watch.expiresAt, ko)}</time></dd>
                  </div>
                  <div>
                    <dt>{text(ko, "Finished", "완료")}</dt>
                    <dd>{snapshot.watch.finishedAt === null
                      ? "—"
                      : <time dateTime={snapshot.watch.finishedAt}>{formatTimestamp(snapshot.watch.finishedAt, ko)}</time>}</dd>
                  </div>
                  <div>
                    <dt>{text(ko, "Accepted sequence", "수락 시퀀스")}</dt>
                    <dd>{snapshot.watch.sequence ?? "—"}</dd>
                  </div>
                </>
              )}
              <div>
                <dt>{text(ko, "Status as of", "상태 기준 시각")}</dt>
                <dd><time dateTime={snapshot.asOf}>{formatTimestamp(snapshot.asOf, ko)}</time></dd>
              </div>
            </dl>

            {snapshot.attempts.length > 0 && (
              <section className="rc-device-actions__attempts" aria-label={text(ko, "Report delivery attempts", "보고 전달 시도")}>
                <h4>{text(ko, "Delivery attempts", "전달 시도")}</h4>
                <ul>
                  {snapshot.attempts.map(attempt => {
                    const labels = ATTEMPT_LABELS[attempt.state];
                    return (
                      <li key={`${attempt.attempt}:${attempt.claimedAt}`}>
                        #{attempt.attempt} · {labels === undefined ? attempt.state : ko ? labels[1] : labels[0]} ·{" "}
                        {formatTimestamp(attempt.claimedAt, ko)} → {formatTimestamp(attempt.expiresAt, ko)}
                        {attempt.sequence > 0 ? ` · ${text(ko, "seq", "시퀀스")} ${attempt.sequence}` : ""}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
          </div>
        </details>
      )}
    </section>
  );
}
