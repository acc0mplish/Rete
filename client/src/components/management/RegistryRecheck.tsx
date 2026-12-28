import { useId, useLayoutEffect, useState } from "react";
import { readAssetLookup } from "./AssetLookup.tsx";
import { RegistryRecheckResult } from "./RegistryRecheckResult.tsx";
import type { AssetLookup, Inventory, InventoryError, ManagementSession, OnboardingItem } from "./contracts.ts";
import { canRecheckRegistry, compareRegistry } from "./registryRecheck.ts";

interface RegistryRecheckProps {
  readonly inventory: Pick<Inventory, "getAssetLookup">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
  readonly row: OnboardingItem;
  readonly open: boolean;
  readonly onToggle: () => void;
}

type RecheckState =
  | { kind: "loading" | "idle" | "error" }
  | { kind: "ready"; data: AssetLookup };

function RegistryRecheckPanel({
  inventory, session, onAccessError, row,
}: Pick<RegistryRecheckProps, "inventory" | "session" | "onAccessError" | "row">) {
  const [state, setState] = useState<RecheckState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);
  const { id } = row;

  useLayoutEffect(() => {
    const controller = new AbortController();
    setState({ kind: "loading" });
    void readAssetLookup({ inventory, session, onAccessError }, id, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      if (!result) setState({ kind: "idle" });
      else if (result.ok) setState({ kind: "ready", data: result.data });
      else setState({ kind: "error" });
    });
    return () => controller.abort();
  }, [inventory, session, onAccessError, id, attempt]);

  if (state.kind === "error" || (state.kind === "ready" && compareRegistry(row, state.data) === "invalid")) {
    return (
      <>
        <p role="alert">현재 등록부를 조회하지 못했습니다.</p>
        <button type="button" className="org-button" data-testid="registry-recheck-retry"
          onClick={() => setAttempt(value => value + 1)}>
          다시 조회
        </button>
      </>
    );
  }

  return (
    <div role="status">
      {state.kind === "loading" && <p>현재 등록부를 조회하는 중입니다.</p>}
      {state.kind === "ready" && <RegistryRecheckResult row={row} data={state.data} />}
    </div>
  );
}

export function RegistryRecheck({ inventory, session, onAccessError, row, open, onToggle }: RegistryRecheckProps) {
  const panelId = useId();
  if (!canRecheckRegistry(inventory, session, row)) return null;

  return (
    <>
      <button type="button" className="org-button" data-testid="registry-recheck-toggle"
        aria-expanded={open} aria-controls={panelId} onClick={onToggle}>
        현재 등록부 대조
      </button>
      <div id={panelId} hidden={!open}>
        {open && (
          <RegistryRecheckPanel
            key={JSON.stringify([
              session.organization.id, session.principal.id, session.scopeRevision,
              row.id, row.siteId, row.generation, row.stage,
            ])}
            inventory={inventory} session={session} onAccessError={onAccessError} row={row}
          />
        )}
      </div>
    </>
  );
}
