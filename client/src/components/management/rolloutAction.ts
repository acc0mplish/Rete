import type { BulkPreflightItem } from "./contracts.ts";
import { preflightAction } from "./preflightActions.ts";

export type RolloutAction = "evidence" | "space" | "platform" | "unknown" | "architecture" | "build";

export function rolloutAction(item: BulkPreflightItem): RolloutAction {
  const action = preflightAction(item);
  if (action !== "none") return action;

  const arch = item.preflight?.arch;
  return arch === "x64" || arch === "arm64" ? "build" : "architecture";
}
