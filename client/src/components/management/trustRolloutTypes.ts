import type { InventoryResult, ScopeRevision } from "./contracts.ts";

export const TRUST_ROLLOUT_STATUSES = [
  "target", "previous", "unexpected", "unreported", "stale", "suspended", "outage",
] as const;

export type TrustRolloutStatus = (typeof TRUST_ROLLOUT_STATUSES)[number];

export interface TrustRolloutRow {
  readonly id: string;
  readonly site: string;
  readonly generation: number;
  readonly status: TrustRolloutStatus;
  readonly receivedAt: string | null;
}

export interface TrustRolloutPage {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly revision: number | null;
  readonly counts: Readonly<Record<TrustRolloutStatus, number>>;
  readonly total: number;
  readonly offset: number;
  readonly items: readonly TrustRolloutRow[];
  readonly status?: TrustRolloutStatus;
  readonly device?: string;
  readonly matched?: number;
}

export interface TrustRolloutInventory {
  getTrustRollout?(offset: number, options: {
    readonly scopeRevision: ScopeRevision;
    readonly signal: AbortSignal;
    readonly status?: TrustRolloutStatus | undefined;
    readonly device?: string | undefined;
  }): Promise<InventoryResult<TrustRolloutPage>>;
}
