import type { ScopeRevision } from "./contracts.ts";
import type { RelayNoticeTarget } from "./relayNoticeTypes.ts";

export interface RelayOwnerSummary extends RelayNoticeTarget {
  readonly scopeRevision: ScopeRevision;
  readonly assignmentRevision: string;
  readonly affected: number;
  readonly unassigned: number;
  readonly orphaned: number;
  readonly owners: readonly { readonly id: string; readonly count: number }[];
}

export interface RelayOwnerCommand extends RelayNoticeTarget {
  readonly assignmentRevision: string;
  readonly ownerId: string | null;
}
