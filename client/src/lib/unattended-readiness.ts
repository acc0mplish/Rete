export interface UnattendedEvidence {
  readonly permission: "allowed" | "denied" | "unknown";
  readonly report: "fresh" | "stale" | "unknown";
  readonly platform: "supported" | "blocked" | "unknown";
  readonly installation: "supported" | "blocked" | "unknown";
  readonly session: "active" | "signed-out" | "unknown";
  readonly lock: "unlocked" | "locked" | "unknown";
  readonly policy: "allow" | "deny" | "unknown";
  readonly approval: "approved" | "not-required" | "required" | "unknown";
}

const requiredEvidence = {
  permission: "allowed",
  report: "fresh",
  platform: "supported",
  installation: "supported",
  session: "active",
  lock: "unlocked",
  policy: "allow",
} as const;

export function unattendedBlockers(evidence: Partial<UnattendedEvidence> | null | undefined): (keyof UnattendedEvidence)[] {
  const keys = Object.keys(requiredEvidence) as (keyof typeof requiredEvidence)[];
  const blockers: (keyof UnattendedEvidence)[] = keys.filter(key => evidence?.[key] !== requiredEvidence[key]);
  if (evidence?.approval !== "approved" && evidence?.approval !== "not-required") blockers.push("approval");
  return blockers;
}
