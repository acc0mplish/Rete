import { useLayoutEffect, useRef, useState } from "react";
import { originalReadiness, preflightRecovery, type RecoveryHistory, type RecoveryRow } from "../../../management/preflightRecovery.ts";
import type { BulkPreflightPage, BulkPreflightRequest, BulkPreflightResult, Inventory, InventoryError } from "./contracts.ts";
import { rolloutFollowup, type RolloutFollowup } from "./rolloutFollowup.ts";
import { RolloutFollowupView } from "./RolloutFollowupView.tsx";
import { RolloutExclusions } from "./RolloutExclusions.tsx";
import { rolloutExclusions, type ExclusionRow } from "./rolloutExclusions.ts";
import { InstallReadiness } from "./InstallReadiness.tsx";
import { useRolloutRecoveryHistory, type QueryHistory } from "./rolloutRecoveryHistory.ts";

export interface RolloutRecheckAccess {
  inventory: Pick<Inventory, "previewPreflight">;
  targets: BulkPreflightRequest["targets"];
  onAccessError: (error: InventoryError) => void;
  onStale: () => void;
}

type RecheckOutcome =
  | { kind: "ready"; result: RolloutFollowup; exclusions: ExclusionRow[]; readiness: RecoveryRow[] }
  | { kind: "stale" | "error" | "discarded" };

export async function readRolloutRecheck(
  original: BulkPreflightPage, access: RolloutRecheckAccess, signal: AbortSignal,
  history?: RecoveryHistory,
): Promise<RecheckOutcome> {
  const { inventory, targets, onAccessError } = access;
  if (signal.aborted) return { kind: "discarded" };
  if (original.items.length !== targets.length ||
    targets.some(({ id }, index) => original.items[index]?.id !== id)) return { kind: "stale" };
  let response: BulkPreflightResult | undefined;
  try {
    response = await inventory.previewPreflight?.({ targets }, {
      scopeRevision: original.scopeRevision, signal, includeVersionEvidence: true, staleOnIdentityMismatch: true,
    });
  } catch {
    return { kind: signal.aborted ? "discarded" : "error" };
  }

  if (response && !response.ok && (response.error?.status === 401 || response.error?.status === 403)) {
    onAccessError(response.error);
  }
  if (signal.aborted) return { kind: "discarded" };
  if (!response) return { kind: "error" };
  if (response.ok !== true) {
    return { kind: response.error?.status === 409 || response.error?.status === 404 ? "stale" : "error" };
  }

  const current = response.data;
  if (!Array.isArray(current?.items)) return { kind: "error" };
  if (current.scopeRevision !== original.scopeRevision || current.items.length !== targets.length ||
    targets.some(({ id }, index) => current.items[index]?.id !== id)) return { kind: "stale" };
  const result = rolloutFollowup(original, current);
  if (!result) return { kind: "error" };
  const exclusions = rolloutExclusions(original, current);
  if (!exclusions) return { kind: "error" };
  const readiness = preflightRecovery(original, current, history);
  const unverified = new Set(readiness.filter(row => row.kind === "unverified").map(row => row.id));
  const replacements = new Set(current.items.filter((item, index) =>
    item.generation > original.items[index].generation).map(item => item.id));
  for (const row of result.rows) {
    if (unverified.has(row.id) && !replacements.has(row.id)) {
      row.outcome = "unverified";
      row.action = "evidence";
      row.after = null;
      row.receivedAt = null;
    }
  }
  return {
    kind: "ready", result, readiness,
    exclusions: exclusions.filter(row => replacements.has(row.id) || !unverified.has(row.id)),
  };
}

type State = Extract<RecheckOutcome, { kind: "ready" }> | { kind: "idle" | "loading" | "error" };

export function RolloutRecheck({ original, access, history: shared }: {
  original: BulkPreflightPage; access: RolloutRecheckAccess; history?: QueryHistory;
}) {
  const [state, setState] = useState<State>({ kind: "idle" });
  const [requestNumber, setRequestNumber] = useState(0);
  const pending = useRef<AbortController | null>(null);
  const local = useRolloutRecoveryHistory(original, access);
  const history = shared ?? local;
  const { inventory, targets, onAccessError } = access;

  useLayoutEffect(() => {
    setState({ kind: "idle" });
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [original, inventory, targets, onAccessError]);

  async function run() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setRequestNumber(number => number + 1);
    setState({ kind: "loading" });
    const next = new Map(history.current);
    const outcome = await readRolloutRecheck(original, access, controller.signal, next);
    if (pending.current !== controller) return;
    pending.current = null;
    if (outcome.kind === "stale") {
      setState({ kind: "idle" });
      access.onStale();
    } else if (outcome.kind === "ready") {
      history.current = next;
      setState(outcome);
    } else if (outcome.kind === "error") {
      setState({ kind: "error" });
    }
  }

  return <>
    <button type="button" data-testid="rollout-recheck" disabled={state.kind === "loading"}
      onClick={() => void run()}>후속 보고 조회</button>
    {state.kind === "loading" && <p role="status">후속 보고를 조회하는 중입니다.</p>}
    {state.kind === "error" && <p role="alert">후속 보고를 조회하지 못했습니다. 다시 시도해 주세요.</p>}
    {state.kind === "ready"
      ? <InstallReadiness key={`readiness-${requestNumber}`} rows={state.readiness} asOf={state.result.asOf} refreshed />
      : <InstallReadiness key="original" rows={originalReadiness(original, history.current)} asOf={original.asOf} />}
    {state.kind === "ready" && state.result.rows.length > 0 &&
      <RolloutFollowupView key={requestNumber} result={state.result} />}
    {state.kind === "ready" && state.exclusions.length > 0 &&
      <RolloutExclusions key={`exclusions-${requestNumber}`} rows={state.exclusions} />}
  </>;
}
