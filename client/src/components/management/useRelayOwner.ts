import { useState } from "react";
import type { Inventory, RelayNoticeItem, RelayNoticeResult, ScopeRevision } from "./contracts.ts";
import type { RelayOwnerCommand, RelayOwnerSummary } from "./relayOwnerTypes.ts";

export type RelayOwnerMethods = {
  read: NonNullable<Inventory["getRelayOwners"]>;
  assign: NonNullable<Inventory["assignRelayOwner"]>;
};

export type RelayOwnerView = {
  item: RelayNoticeItem;
  summary: RelayOwnerSummary | null;
};

export type RelayOwnerApproval = {
  item: RelayNoticeItem;
  summary: RelayOwnerSummary;
  ownerId: string | null;
};

export function validOwnerId(id: string) {
  return id.length >= 1 && id.length <= 64 && !/[^A-Za-z0-9_-]/.test(id);
}

export function allAssignedTo(summary: RelayOwnerSummary, ownerId: string | null) {
  return ownerId === null
    ? summary.unassigned === summary.affected
    : summary.owners.length === 1 && summary.owners[0]?.id === ownerId &&
      summary.owners[0].count === summary.affected;
}

export function matchesOwnerItem(summary: RelayOwnerSummary, item: RelayNoticeItem) {
  return summary.pool === item.pool && summary.revision === item.revision && summary.affected === item.affected;
}

export type RelayNoticeApproval = RelayNoticeItem | RelayOwnerApproval | null;

export function useRelayOwner({ methods, scopeRevision, confirmation, setConfirmation, run, accept, hideRequest }: {
  methods: RelayOwnerMethods | undefined;
  scopeRevision: ScopeRevision;
  confirmation: RelayNoticeApproval;
  setConfirmation: (value: RelayNoticeApproval) => void;
  run: (operation: "owner-read" | "owner-write", perform: (signal: AbortSignal) => Promise<void>) => Promise<void>;
  accept: (result: RelayNoticeResult<RelayOwnerSummary>, signal: AbortSignal) => RelayOwnerSummary | undefined;
  hideRequest: () => void;
}) {
  const [view, setView] = useState<RelayOwnerView | null>(null);
  const approval = confirmation && "ownerId" in confirmation ? confirmation : null;

  function clear() {
    setView(null);
  }

  function open(item: RelayNoticeItem) {
    setConfirmation(null);
    setView({ item, summary: null });
  }

  function cancel() {
    if (approval) setConfirmation(null);
  }

  function close() {
    hideRequest();
    setConfirmation(null);
    clear();
  }

  function read() {
    if (!methods || !view) return;
    const { item } = view;
    const { pool, revision } = item;
    void run("owner-read", async signal => {
      setConfirmation(null);
      setView({ item, summary: null });
      const summary = accept(await methods.read({ pool, revision }, { scopeRevision, signal }), signal);
      if (!summary) return;
      if (!matchesOwnerItem(summary, item)) throw new Error();
      setView({ item, summary });
    });
  }

  function review(ownerId: string | null) {
    if (!view?.summary || (ownerId !== null && !validOwnerId(ownerId)) ||
      allAssignedTo(view.summary, ownerId)) return;
    setConfirmation({ item: view.item, summary: view.summary, ownerId });
  }

  function confirm() {
    if (!methods || !approval || approval.item !== view?.item || approval.summary !== view.summary) return;
    const { item, ownerId, summary } = approval;
    const { pool, revision, assignmentRevision } = summary;
    const command: RelayOwnerCommand = { pool, revision, assignmentRevision, ownerId };
    void run("owner-write", async signal => {
      setConfirmation(null);
      const result = accept(await methods.assign(command, { scopeRevision, signal }), signal);
      if (!result) return;
      if (!matchesOwnerItem(result, item) || result.assignmentRevision === assignmentRevision ||
        !allAssignedTo(result, ownerId)) throw new Error();
      setView({ item, summary: result });
    });
  }

  return { view, approval, clear, open, close, read, review, confirm, cancel };
}
