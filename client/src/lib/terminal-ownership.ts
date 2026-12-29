export type TerminalBinding = Readonly<{
  assigneeId: string;
  organizationId: string;
  targetId: string;
  approvalGeneration: number;
}>;

export type OwnershipStatus = "active" | "expired" | "revoked" | "hostEnded";

export type OwnershipState = Readonly<{
  binding: TerminalBinding;
  status: OwnershipStatus;
  revision: number;
}>;

export type ResumeDenial =
  | "expired"
  | "revoked"
  | "hostEnded"
  | "assigneeMismatch"
  | "organizationMismatch"
  | "targetMismatch"
  | "approvalGenerationMismatch";

export type ResumeDecision =
  | Readonly<{ allowed: true }>
  | Readonly<{ allowed: false; reason: ResumeDenial }>;

function validText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function freezeBinding(binding: TerminalBinding): TerminalBinding {
  if (!binding || !validText(binding.assigneeId) || !validText(binding.organizationId)
    || !validText(binding.targetId) || !validGeneration(binding.approvalGeneration)) {
    throw new RangeError("Invalid terminal ownership binding");
  }
  return Object.freeze({
    assigneeId: binding.assigneeId,
    organizationId: binding.organizationId,
    targetId: binding.targetId,
    approvalGeneration: binding.approvalGeneration,
  });
}

export function sameBinding(a: TerminalBinding, b: TerminalBinding): boolean {
  return a.assigneeId === b.assigneeId
    && a.organizationId === b.organizationId
    && a.targetId === b.targetId
    && a.approvalGeneration === b.approvalGeneration;
}

export function createOwnership(binding: TerminalBinding): OwnershipState {
  return Object.freeze({ binding: freezeBinding(binding), status: "active" as const, revision: 1 });
}

const ALLOWED: ResumeDecision = Object.freeze({ allowed: true });

function denied(reason: ResumeDenial): ResumeDecision {
  return Object.freeze({ allowed: false, reason });
}

export function checkResume(ownership: OwnershipState, request: TerminalBinding): ResumeDecision {
  if (ownership.status === "expired") return denied("expired");
  if (ownership.status === "revoked") return denied("revoked");
  if (ownership.status === "hostEnded") return denied("hostEnded");
  if (request.assigneeId !== ownership.binding.assigneeId) return denied("assigneeMismatch");
  if (request.organizationId !== ownership.binding.organizationId) return denied("organizationMismatch");
  if (request.targetId !== ownership.binding.targetId) return denied("targetMismatch");
  if (request.approvalGeneration !== ownership.binding.approvalGeneration) {
    return denied("approvalGenerationMismatch");
  }
  return ALLOWED;
}

export function changeAssignee(
  ownership: OwnershipState, assigneeId: string, approvalGeneration: number,
): OwnershipState {
  if (!validText(assigneeId) || !validGeneration(approvalGeneration)) {
    throw new RangeError("Invalid terminal assignee");
  }
  if (ownership.status !== "active") return ownership;
  if (approvalGeneration < ownership.binding.approvalGeneration) {
    throw new RangeError("Approval generation cannot go backwards");
  }
  if (assigneeId === ownership.binding.assigneeId
    && approvalGeneration === ownership.binding.approvalGeneration) return ownership;
  return Object.freeze({
    binding: Object.freeze({ ...ownership.binding, assigneeId, approvalGeneration }),
    status: "active" as const,
    revision: ownership.revision + 1,
  });
}

function terminal(ownership: OwnershipState, status: Exclude<OwnershipStatus, "active">): OwnershipState {
  if (ownership.status !== "active") return ownership;
  return Object.freeze({ binding: ownership.binding, status, revision: ownership.revision + 1 });
}

export function expireOwnership(ownership: OwnershipState): OwnershipState {
  return terminal(ownership, "expired");
}

export function revokeOwnership(ownership: OwnershipState): OwnershipState {
  return terminal(ownership, "revoked");
}

export function hostEndOwnership(ownership: OwnershipState): OwnershipState {
  return terminal(ownership, "hostEnded");
}
