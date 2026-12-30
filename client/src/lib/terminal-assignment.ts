import type { TerminalOwnershipController, TerminalWindow } from "./terminal-lifecycle.ts";
import { freezeBinding, sameBinding, type TerminalBinding } from "./terminal-ownership.ts";

export type TerminalAssignmentScope = Readonly<{
  sessionId: string;
  window: TerminalWindow;
  controller: TerminalOwnershipController;
}>;

export type TerminalAssignment = Readonly<{
  scope: TerminalAssignmentScope;
  binding: TerminalBinding;
  ownerId: string;
  policyAllows: boolean;
  grantAllows: boolean;
  expiresAt: number;
}>;

export type TerminalAssignmentRegistration = Readonly<{
  controller: TerminalOwnershipController;
  window: TerminalWindow;
  binding: TerminalBinding;
  terminalToken: string;
  current: (scope: TerminalAssignmentScope) => TerminalAssignment | null;
  now?: () => number;
}>;

export function createTerminalAssignment(sessionId: string, registration: TerminalAssignmentRegistration) {
  const { controller, window, current, now = Date.now } = registration;
  let terminalToken = registration.terminalToken;
  let remaining = 0;
  const scope = Object.freeze({ sessionId, window, controller });
  const binding = freezeBinding(registration.binding);
  const revision = controller.getSnapshot().ownership.revision;
  let lastTime = -Infinity;
  let deadline: number | undefined;
  let denied = false;
  let opening: { term: number; sid: number; transport: number | undefined } | null = null;
  let opened = false;

  function permits() {
    if (denied) return false;
    try {
      const assignment = current(scope);
      const ownership = controller.getSnapshot().ownership;
      const time = now();
      if (!denied && assignment?.scope === scope && sameBinding(assignment.binding, binding)
        && assignment.ownerId === binding.assigneeId && ownership.revision === revision
        && controller.permitsAssignment(window, binding) && assignment.policyAllows === true
        && assignment.grantAllows === true && typeof terminalToken === "string" && terminalToken.length > 0
        && Number.isFinite(assignment.expiresAt) && (deadline === undefined || deadline === assignment.expiresAt)
        && Number.isFinite(time) && time >= lastTime) {
        deadline = assignment.expiresAt;
        lastTime = time;
        remaining = assignment.expiresAt - time;
        if (remaining > 0) return true;
        denied = true;
        controller.expire();
      }
    } catch {
      // A managed session cannot proceed without a current decision.
    }
    denied = true;
    return false;
  }

  function matches(term: number, sid: number | null, transport: number | undefined) {
    return opening !== null && opening.term === term && opening.sid === sid && opening.transport === transport;
  }

  return {
    scope, binding, permits,
    remaining: () => remaining,
    end() {
      denied = true;
      opening = null;
      opened = false;
      terminalToken = "";
      controller.terminate(window);
    },
    matchesToken: (token: string | null) => terminalToken.length > 0 && token === terminalToken,
    engaged: () => opening !== null,
    pendingOrActive: matches,
    reset() { opening = null; opened = false; },
    invalidate() { denied = true; opening = null; opened = false; },
    begin(term: number, sid: number, transport: number | undefined) {
      if (!permits()) return false;
      opening = { term, sid, transport };
      opened = false;
      return true;
    },
    accept(term: number, sid: number | null, transport: number | undefined, resumed: boolean, token: string) {
      if (opened || !matches(term, sid, transport) || !permits()) return false;
      if (resumed !== true || token !== terminalToken) {
        denied = true;
        return false;
      }
      opened = true;
      return true;
    },
    active(term: number, sid: number | null, transport: number | undefined) {
      return opened && matches(term, sid, transport) && permits();
    },
  };
}

export type PreparedTerminalAssignment = ReturnType<typeof createTerminalAssignment>;
