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

export function useEnrollmentHold({
  inventory, sessionKey, scopeRevision, enabled, active, onAccessError,
}: {
  inventory: EnrollmentHoldInventory;
  sessionKey: string | null;
  scopeRevision: string | undefined;
  enabled: boolean;
  active: boolean;
  onAccessError: (error: InventoryError) => void;
}) {
  const handle = useMemo(() => sessionKey && scopeRevision &&
    typeof inventory.getEnrollmentHold === "function" && typeof inventory.changeEnrollmentHold === "function"
    ? {
      scopeRevision, observedSequence: null as number | null,
      write: null as AbortController | null, accessError: null as InventoryError | null,
    }
    : null, [inventory, sessionKey, scopeRevision]);
  const current = useRef<typeof handle>(null);
  const view = useRef<{ open: boolean } | null>(null);
  const read = useRef<AbortController | null>(null);
  const access = useRef<typeof onAccessError | null>(null);
  const [state, setState] = useState<State>(CLOSED);
  const [queueVersion, setQueueVersion] = useState(0);
  const [writing, setWriting] = useState(false);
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
    if (!origin?.open || !active || !handle || current.current !== handle || !get || !change ||
      read.current || handle.write) return;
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
        return command ? await change.call(inventory, command, options) : await get.call(inventory, options);
      } catch {
        return null;
      }
    })();

    if (current.current !== handle) return;
    if (command) {
      handle.write = null;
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

    const status = result && !result.ok ? result.error.status : undefined;
    setState({ kind: "error", message: status === 404 ? UNSUPPORTED
      : status === 409 ? "검토한 등록 상태가 바뀌었습니다. 다시 조회한 뒤 확인해 주세요."
      : command ? WRITE_FAILED : READ_FAILED });
  }

  return { available: !!handle && active, state, writing, queueVersion, toggle, request, history };
}
