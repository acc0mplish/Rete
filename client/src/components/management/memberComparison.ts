import type { MemberScopeItem } from "./contracts";

function memberSiteScope(
  member: MemberScopeItem,
  sites: ReadonlyMap<string, string>,
): ReadonlySet<string> | null | undefined {
  if (member.role === "admin") {
    return member.siteIds === null ? null : undefined;
  }
  if (member.role !== "viewer" || !Array.isArray(member.siteIds)) return undefined;

  const assigned = new Set<string>();
  for (const id of member.siteIds) {
    if (typeof id !== "string" || id.trim() === "" || !sites.has(id) || assigned.has(id)) {
      return undefined;
    }
    assigned.add(id);
  }
  return assigned;
}

export function compareMemberSites(
  left: MemberScopeItem,
  right: MemberScopeItem,
  sites: ReadonlyMap<string, string>,
): { common: string[]; leftOnly: string[]; rightOnly: string[] } | null {
  if (!left || !right ||
      typeof left.id !== "string" || left.id.trim() === "" ||
      typeof right.id !== "string" || right.id.trim() === "" ||
      left.id === right.id) {
    return null;
  }

  const leftScope = memberSiteScope(left, sites);
  const rightScope = memberSiteScope(right, sites);
  if (leftScope === undefined || rightScope === undefined) return null;

  const common: string[] = [];
  const leftOnly: string[] = [];
  const rightOnly: string[] = [];

  for (const id of sites.keys()) {
    const inLeft = leftScope === null || leftScope.has(id);
    const inRight = rightScope === null || rightScope.has(id);
    if (inLeft && inRight) common.push(id);
    else if (inLeft) leftOnly.push(id);
    else if (inRight) rightOnly.push(id);
  }

  return { common, leftOnly, rightOnly };
}
