import type { InventoryResult, ScopeRevision } from "./contracts.ts";

export interface EnrollmentHold {
  readonly scopeRevision: ScopeRevision;
  readonly revision: string;
  readonly paused: boolean;
  readonly sequence: number;
  readonly approved: number;
  readonly proofs: number;
  readonly codes: number;
  readonly changedAt: string | null;
}

export interface EnrollmentHoldHistory {
  readonly scopeRevision: ScopeRevision;
  readonly sequence: number;
  readonly events: readonly {
    readonly sequence: number;
    readonly action: "pause" | "resume";
    readonly changedAt: string;
    readonly approved: number;
    readonly proofs: number;
    readonly codes: number;
  }[];
}

export interface EnrollmentHoldCommand {
  readonly action: "pause" | "resume";
  readonly revision: string;
  readonly sequence: number;
}

interface EnrollmentHoldRequest {
  readonly scopeRevision: ScopeRevision;
  readonly signal: AbortSignal;
}

type EnrollmentHoldChangeResult = InventoryResult<EnrollmentHold>
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-review" | "stale-session" } };

export interface EnrollmentHoldInventory {
  getEnrollmentHold?(request: EnrollmentHoldRequest): Promise<InventoryResult<EnrollmentHold>>;
  getEnrollmentHoldHistory?(request: EnrollmentHoldRequest): Promise<InventoryResult<EnrollmentHoldHistory>>;
  changeEnrollmentHold?(
    command: EnrollmentHoldCommand,
    request: EnrollmentHoldRequest & { readonly sessionRevision: string },
  ): Promise<EnrollmentHoldChangeResult>;
}
