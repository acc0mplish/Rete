import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { InventoryError } from "./contracts.ts";
import type { EnrollmentHold, EnrollmentHoldCommand, EnrollmentHoldInventory } from "./enrollmentHoldTypes.ts";
import { useEnrollmentHoldHistory } from "./useEnrollmentHoldHistory.ts";

type State =
  | { kind: "closed" | "idle" | "loading" | "saving" }
  | { kind: "error"; message: string }
  | { kind: "ready"; hold: EnrollmentHold; saved: boolean };

const CLOSED = { kind: "closed" } as const;
const IDLE = { kind: "idle" } as const;
const UNSUPPORTED = "이 서버는 신규 등록 일시 정지를 지원하지 않습니다.";
const READ_FAILED = "등록 상태를 확인하지 못했습니다. 다시 조회해 주세요.";
const WRITE_FAILED = "변경 결과를 확인하지 못했습니다. 다시 조회해 현재 상태를 확인해 주세요.";
const STALE_SESSION = "로그인 세션이 변경되었습니다. 관리 화면을 새로고침한 뒤 등록 상태를 다시 확인해 주세요.";

export function useEnrollmentHold({
  inventory, sessionKey, sessionRevision, scopeRevision, enabled, active, onAccessError,
}: {
  inventory: EnrollmentHoldInventory;
  sessionKey: string | null;
  sessionRevision: string | undefined;
  scopeRevision: string | undefined;
  enabled: boolean;
  active: boolean;
  onAccessError: (error: InventoryError) => void;
}) {
  const handle = useMemo(() => sessionKey && scopeRevision &&
    typeof inventory.getEnrollmentHold === "function" && typeof inventory.changeEnrollmentHold === "function"
    ? {
      scopeRevision, sessionRevision, staleSession: false, observedSequence: null as number | null,
      write: null as AbortController | null, accessError: null as InventoryError | null,
    }
    : null, [inventory, sessionKey, sessionRevision, scopeRevision]);
  const current = useRef<typeof handle>(null);
  const view = useRef<{ open: boolean } | null>(null);
  const read = useRef<AbortController | null>(null);
  const access = useRef<typeof onAccessError | null>(null);
  const [state, setState] = useState<State>(CLOSED);
  const [queueVersion, setQueueVersion] = useState(0);
  const [writing, setWriting] = useState(false);
  const reviewedSession = handle?.sessionRevision;
  const canChange = !!reviewedSession && reviewedSession.length === 32 &&
    /^[0-9a-f]{32}$/.test(reviewedSession) && !handle?.staleSession;
  const history = useEnrollmentHoldHistory(
    inventory, handle, active && enabled && state.kind === "ready" && !state.saved ? state.hold : null,
    reportAccessError,
  );

  function reportAccessError(error: InventoryError) {
    if (!handle || current.current !== handle) return;
    // Revalidation can still replace this login. Defer until the same handle is confirmed.
    if (access.current) access.current(error);
    else handle.accessError = error;
  }

  useLayoutEffect(() => {
    current.current = handle;
    setWriting(false);
    return () => { current.current = null; };
  }, [handle]);

  useLayoutEffect(() => {
    view.current = active && handle ? { open: false } : null;
    setState(CLOSED);
    return () => {
      view.current = null;
      read.current = null;
    };
  }, [active, handle]);

  useLayoutEffect(() => {
    access.current = enabled ? onAccessError : null;
    if (enabled && handle?.accessError) {
      const error = handle.accessError;
      handle.accessError = null;
      onAccessError(error);
    }
    return () => { access.current = null; };
  }, [enabled, handle, onAccessError]);

  function toggle() {
    const open = state.kind === "closed";
    if (!handle || current.current !== handle || !view.current || view.current.open === open) return;
    history.close();
    view.current = { open };
    read.current = null;
    setState(open ? IDLE : CLOSED);
  }

  async function request(command?: EnrollmentHoldCommand) {
    const origin = view.current;
    const get = inventory.getEnrollmentHold;
    const change = inventory.changeEnrollmentHold;
    if (!origin?.open || !active || !enabled || !handle || current.current !== handle || !get || !change ||
      read.current || handle.write) return;
    if (command && (!canChange || !reviewedSession || handle.staleSession || state.kind !== "ready" ||
      command.revision !== state.hold.revision || command.sequence !== state.hold.sequence ||
      command.action !== (state.hold.paused ? "resume" : "pause"))) return;
    history.close();
    const controller = new AbortController();
    if (command) {
      handle.write = controller;
      setWriting(true);
    } else {
      read.current = controller;
    }
    setState({ kind: command ? "saving" : "loading" });
    const options = { scopeRevision: handle.scopeRevision, signal: controller.signal };
    const result = await (async () => {
      try {
        return command && reviewedSession
          ? await change.call(inventory, command, { ...options, sessionRevision: reviewedSession })
          : await get.call(inventory, options);
      } catch {
        return null;
      }
    })();

    if (current.current !== handle) return;
    const error = result && !result.ok ? result.error : undefined;
    const staleSession = command && error?.status === 409 && error.code === "stale-session";
    if (command) {
      handle.write = null;
      if (staleSession) handle.staleSession = true;
      setWriting(false);
      // A scope-mismatched success can also surface as a 403 from the transport.
      if (!result || result.ok || result.error.status === 503 ||
        result.error.status === 409 || result.error.status === 403) {
        setQueueVersion(version => version + 1);
      }
    }

    // A dismissed read can still report lost access for this account.
    const currentRead = read.current === controller;
    if (currentRead) read.current = null;
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      reportAccessError(result.error);
      return;
    }
    if (view.current !== origin || (!command && !currentRead)) return;

    const hold = result?.ok ? result.data : null;
    if (hold?.scopeRevision === handle.scopeRevision && (!command ||
      (hold.paused === (command.action === "pause") && hold.sequence === command.sequence + 1 &&
        hold.revision !== command.revision))) {
      // The first observation may follow an external pause and resume.
      if (!command && handle.observedSequence !== hold.sequence) {
        setQueueVersion(version => version + 1);
      }
      handle.observedSequence = hold.sequence;
      setState({ kind: "ready", hold, saved: !!command });
      return;
    }

    if (staleSession) {
      setState(IDLE);
      return;
    }
    const status = error?.status;
    setState({ kind: "error", message: status === 404 ? UNSUPPORTED
      : status === 409 ? "검토한 등록 상태가 바뀌었습니다. 다시 조회한 뒤 확인해 주세요."
      : command ? WRITE_FAILED : READ_FAILED });
  }

  const sessionRecovery = handle?.staleSession ? STALE_SESSION : null;
  return { available: !!handle && active, canChange, sessionRecovery, state, writing, queueVersion, toggle, request, history };
}
