import type { PolicyAction, PolicyPreviewItem } from "./contracts.ts";

export type RuleSource = "organization" | "group" | "device";
export type SourceFilter = "all" | RuleSource | "multiple" | "localDeny";

const sources: readonly RuleSource[] = ["organization", "group", "device"];

export function ruleSources(item: PolicyPreviewItem): RuleSource[] {
  return sources.filter((source) => item[source] === item.proposed);
}

export function localProjection(item: PolicyPreviewItem): {
  action: PolicyAction;
  sources: (RuleSource | "local")[];
} | null {
  if (item.observation === undefined || item.local === "unknown" || item.effective === "unknown") {
    return null;
  }

  const action = item.local === "deny" ? "deny" : item.proposed;
  const matchingSources: (RuleSource | "local")[] = sources.filter((source) => item[source] === action);
  if (item.local === action) matchingSources.push("local");
  return { action, sources: matchingSources };
}

export function localDenialGap(item: PolicyPreviewItem): boolean {
  return item.observation !== undefined && item.local === "deny" &&
    (item.proposed === "allow" || item.proposed === "approval_required");
}

export function matchesRuleSource(item: PolicyPreviewItem, filter: SourceFilter): boolean {
  if (filter === "all") return true;
  if (filter === "localDeny") return localDenialGap(item);

  const matchingSources = ruleSources(item);
  if (filter === "multiple") return matchingSources.length >= 2;
  return matchingSources.includes(filter);
}
