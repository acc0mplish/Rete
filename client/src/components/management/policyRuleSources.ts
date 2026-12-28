import type { PolicyAction, PolicyPreviewItem } from "./contracts.ts";

export type RuleSource = "organization" | "group" | "device";
export type SourceFilter = "all" | RuleSource | "multiple" | "localDeny";
export type PolicyImpact = "stricter" | "looser" | "unchanged" | "unverified";

const sources: readonly RuleSource[] = ["organization", "group", "device"];
const restrictionRank: Record<PolicyAction, number> = { allow: 0, approval_required: 1, deny: 2 };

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

export function policyImpact(item: PolicyPreviewItem): PolicyImpact {
  const projection = localProjection(item);
  if (projection === null || item.effective === "unknown") return "unverified";
  if (projection.action === item.effective) return "unchanged";
  return restrictionRank[projection.action] > restrictionRank[item.effective] ? "stricter" : "looser";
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
