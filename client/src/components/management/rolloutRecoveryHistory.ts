import { useLayoutEffect, useRef } from "react";
import type { RecoveryHistory } from "../../../management/preflightRecovery.ts";
import type { BulkPreflightPage } from "./contracts.ts";
import type { RolloutRecheckAccess } from "./RolloutRecheck.tsx";

export type QueryHistory = { current: RecoveryHistory };

export function useRolloutRecoveryHistory(page: BulkPreflightPage, access?: RolloutRecheckAccess) {
  const history = useRef<RecoveryHistory>(new Map());
  const selection = JSON.stringify(access?.targets.map(({ id, editVersion }) => [id, editVersion]));
  useLayoutEffect(() => {
    history.current = new Map();
  }, [page, page.scopeRevision, access?.inventory, selection]);
  return history;
}
