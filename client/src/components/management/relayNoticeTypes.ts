import type { DeviceId, InventoryResult, LiveInventoryRequest, ScopeRevision } from "./contracts.ts";
import type { RelayOwnerCommand, RelayOwnerSummary } from "./relayOwnerTypes.ts";

export interface RelayNoticeTarget {
  readonly pool: number;
  readonly revision: string;
}

export interface RelayNoticeQuery extends RelayNoticeTarget {
  readonly offset: number;
}

export interface RelayNoticeItem extends RelayNoticeTarget {
  readonly affected: number;
  readonly unread: number;
  readonly lastFailureAt: string;
}

export interface RelayNoticeSummary {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly items: readonly RelayNoticeItem[];
}

export interface RelayNoticeDevice {
  readonly id: DeviceId;
  readonly generation: number;
  readonly siteId: string;
  readonly state: "failed" | "confirming" | "unknown" | "outage" | "suspended";
  readonly lastFailureAt: string;
  readonly acknowledged: boolean;
}

export interface RelayNoticePage extends RelayNoticeQuery {
  readonly scopeRevision: ScopeRevision;
  readonly asOf: string;
  readonly affected: number;
  readonly unread: number;
  readonly items: readonly RelayNoticeDevice[];
}

export interface RelayNoticeAck extends RelayNoticeTarget {
  readonly scopeRevision: ScopeRevision;
  readonly affected: number;
  readonly acknowledged: true;
}

export type RelayNoticeResult<T> = InventoryResult<T>
  | { readonly ok: false; readonly error: { readonly status: 409; readonly code: "stale-review" } };

export type RelayNoticeRequest = LiveInventoryRequest & { readonly scopeRevision: ScopeRevision };

export interface RelayNoticeInventory {
  getRelayNotices?(request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayNoticeSummary>>;
  getRelayNoticeDevices?(query: RelayNoticeQuery, request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayNoticePage>>;
  ackRelayNotice?(target: RelayNoticeTarget, request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayNoticeAck>>;
  getRelayOwners?(target: RelayNoticeTarget, request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayOwnerSummary>>;
  assignRelayOwner?(command: RelayOwnerCommand, request: RelayNoticeRequest): Promise<RelayNoticeResult<RelayOwnerSummary>>;
}
