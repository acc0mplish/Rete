import { useLayoutEffect, useRef, useState } from "react";
import type { InventoryError } from "./contracts.ts";
import type { EnrollmentHold, EnrollmentHoldHistory, EnrollmentHoldInventory } from "./enrollmentHoldTypes.ts";

type HistoryState =
  | { kind: "closed" | "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; events: EnrollmentHoldHistory["events"] };

const CLOSED = { kind: "closed" } as const;
const UNAVAILABLE = "이 서버에서는 등록 변경 이력을 조회할 수 없습니다.";
const FAILED = "등록 변경 이력을 확인하지 못했습니다. 다시 조회해 주세요.";
const MISMATCH = "등록 상태와 변경 이력이 일치하지 않습니다. 등록 상태를 다시 조회해 주세요.";

export function useEnrollmentHoldHistory(
  inventory: EnrollmentHoldInventory,
  context: { scopeRevision: string } | null,
  hold: EnrollmentHold | null,
  onAccessError: (error: InventoryError) => void,
) {
  const [state, setState] = useState<HistoryState>(CLOSED);
  const pending = useRef<AbortController | null>(null);

  function detachPending() {
    // Keep the transport alive so a dismissed read can still report lost access.
    pending.current = null;
  }

  useLayoutEffect(() => {
    setState(CLOSED);
    return detachPending;
  }, [context, hold]);

  function close() {
    detachPending();
    setState(CLOSED);
  }

  async function load() {
    if (!context || !hold || hold.scopeRevision !== context.scopeRevision) return;
    detachPending();
    const get = inventory.getEnrollmentHoldHistory;
    if (!get) {
      setState({ kind: "error", message: UNAVAILABLE });
      return;
    }

    const controller = new AbortController();
    pending.current = controller;
    setState({ kind: "loading" });
    const result = await (async () => {
      try {
        return await get.call(inventory, { scopeRevision: context.scopeRevision, signal: controller.signal });
      } catch {
        return null;
      }
    })();
    const currentRead = pending.current === controller;
    if (currentRead) pending.current = null;
    if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
      onAccessError(result.error);
      return;
    }
    if (!currentRead) return;

    if (result?.ok) {
      const { scopeRevision, sequence, events } = result.data;
      if (scopeRevision !== hold.scopeRevision || sequence !== hold.sequence ||
        (events[0]?.changedAt ?? null) !== hold.changedAt) {
        setState({ kind: "error", message: MISMATCH });
        return;
      }
      setState({ kind: "ready", events });
      return;
    }
    const error = result?.error;
    setState({ kind: "error", message: error?.status === 404 ? UNAVAILABLE : FAILED });
  }

  return { available: !!context && !!hold, state, load, close };
}
