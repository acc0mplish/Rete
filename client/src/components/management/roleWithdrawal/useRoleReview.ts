import { useLayoutEffect, useRef, useState } from "react";
import {
  inspectRole, withdrawRole, type RoleBinding, type RolePermission,
} from "../../../../management/roleWithdrawal/transport.ts";

type Inspection = Awaited<ReturnType<typeof inspectRole>>;
type Receipt = Awaited<ReturnType<typeof withdrawRole>>;
type Command = Parameters<typeof withdrawRole>[0];
type State =
  | { kind: "closed" | "cancelled" | "loading" | "saving" | "changed" | "ended" | "failed" | "refreshFailed" | "refreshChanged" }
  | { kind: "refreshing"; receipt: Receipt }
  | { kind: "ready"; inspection: Inspection; receipt?: Receipt }
  | { kind: "confirm"; command: Command; member: string };

export function useRoleReview(binding: RoleBinding, member: string, onEnded: () => void) {
  const [state, setState] = useState<State>({ kind: "closed" });
  const current = useRef(state);
  const active = useRef<AbortController | null>(null);
  const ended = useRef(onEnded);

  useLayoutEffect(() => {
    ended.current = onEnded;
  }, [onEnded]);

  useLayoutEffect(() => () => {
    const request = active.current;
    active.current = null;
    request?.abort();
  }, []);

  function publish(next: State) {
    current.current = next;
    setState(next);
  }

  function fail(error: unknown, afterWithdrawal: boolean) {
    const status = error && typeof error === "object" && "status" in error ? error.status : undefined;
    if (status === 401 || status === 403) {
      publish({ kind: "ended" });
      ended.current();
    } else if (status === 409) {
      publish({ kind: afterWithdrawal ? "refreshChanged" : "changed" });
    } else {
      publish({ kind: afterWithdrawal ? "refreshFailed" : "failed" });
    }
  }

  async function inspect(request: AbortController, target: RoleBinding, receipt?: Receipt) {
    try {
      const inspection = await inspectRole(target, request.signal);
      if (active.current === request) publish({ kind: "ready", inspection, receipt });
    } catch (error) {
      if (active.current === request) fail(error, receipt !== undefined);
    }
  }

  async function review() {
    if (current.current !== state || active.current || state.kind === "ended" || state.kind === "confirm") return;
    const request = new AbortController();
    active.current = request;
    publish({ kind: "loading" });
    try {
      await inspect(request, binding);
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  function select(permission: RolePermission) {
    if (current.current !== state || active.current || state.kind !== "ready" ||
        !state.inspection.permissions.includes(permission)) return;
    publish({ kind: "confirm", member, command: { ...binding, revision: state.inspection.revision, permission } });
  }

  function dismiss() {
    if (current.current !== state || state.kind === "saving" || state.kind === "ended") return;
    const request = active.current;
    active.current = null;
    request?.abort();
    publish({ kind: state.kind === "confirm" || state.kind === "loading" ? "cancelled" : "closed" });
  }

  async function confirm() {
    if (current.current !== state || active.current || state.kind !== "confirm") return;
    const request = new AbortController();
    active.current = request;
    publish({ kind: "saving" });
    try {
      const { command } = state;
      const receipt = await withdrawRole(command, request.signal);
      if (active.current !== request) return;
      publish({ kind: "refreshing", receipt });
      const { organizationId, memberId, scopeRevision } = command;
      await inspect(request, { organizationId, memberId, scopeRevision }, receipt);
    } catch (error) {
      if (active.current === request) fail(error, false);
    } finally {
      if (active.current === request) active.current = null;
    }
  }

  return { state, review, select, dismiss, confirm };
}
