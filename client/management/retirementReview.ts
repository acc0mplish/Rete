import type { AssetLookup } from "../src/components/management/contracts.ts";
import { validAssetLookup } from "./assetLookup.ts";
import { exactRecord } from "./groupHealth.ts";

const transitions = {
  pause: { from: ["installed"], state: "paused", proof: "operator-attestation" },
  "mark-lost": {
    from: ["installed", "paused", "awaiting-physical-check"], state: "lost", proof: "operator-attestation",
  },
  "request-physical-check": {
    from: ["paused", "lost"], state: "awaiting-physical-check", proof: "operator-attestation",
  },
  "confirm-present": { from: ["awaiting-physical-check"], state: "installed", proof: "physical-presence" },
  "record-disposal": { from: ["awaiting-physical-check"], state: "disposed", proof: "disposal-attestation" },
  unmanage: {
    from: ["installed", "paused", "lost", "awaiting-physical-check", "disposed"],
    state: "unmanaged", proof: "operator-attestation",
  },
  "record-removal": {
    from: ["awaiting-physical-check", "disposed", "unmanaged"], state: "removed", proof: "removal-attestation",
  },
  retire: { from: ["unmanaged", "removed", "disposed"], state: "retired", proof: "operator-attestation" },
} as const;

type Rule = (typeof transitions)[keyof typeof transitions];
type State = Rule["state"];
type Entry = { readonly state: State; readonly revision: number };
export type RetirementReview =
  | { readonly kind: "unknown" }
  | { readonly kind: "registry"; readonly retiredAt: string }
  | { readonly kind: "fixture"; readonly entries: readonly Entry[] };

function eventId(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

// The live lookup contract has no lifecycle journal. Only the isolated fixture
// supplies a complete synthetic journal through a separate component prop.
function fixtureHistory(data: AssetLookup, fixture: unknown): RetirementReview {
  const record = data.record;
  if (record?.kind !== "active" || record.recordedAt > data.asOf ||
      !exactRecord(fixture, ["id", "scopeRevision", "siteId", "generation", "asOf", "events"]) ||
      fixture.id !== data.id || fixture.scopeRevision !== data.scopeRevision ||
      fixture.siteId !== record.siteId || fixture.generation !== record.generation ||
      fixture.asOf !== data.asOf || !Array.isArray(fixture.events) ||
      fixture.events.length < 1 || fixture.events.length > 20) return { kind: "unknown" };

  let state: State = "installed";
  const entries: Entry[] = [];
  const operations = new Set<string>();
  const proofs = new Set<string>();
  // Fixture events follow the journal projection's newest-first order.
  for (let index = fixture.events.length - 1; index >= 0; index--) {
    const revision = entries.length + 1;
    const event: unknown = fixture.events[index];
    if (!exactRecord(event, ["revision", "operationId", "action", "state", "proof"]) ||
        event.revision !== revision || !eventId(event.operationId) ||
        operations.has(event.operationId) || typeof event.action !== "string" ||
        !Object.hasOwn(transitions, event.action)) return { kind: "unknown" };

    const rule: Rule = transitions[event.action as keyof typeof transitions];
    const allowed: readonly State[] = rule.from;
    if (!allowed.includes(state) || event.state !== rule.state ||
        !exactRecord(event.proof, ["kind", "reference"]) || event.proof.kind !== rule.proof ||
        !eventId(event.proof.reference) || proofs.has(event.proof.reference)) return { kind: "unknown" };

    operations.add(event.operationId);
    proofs.add(event.proof.reference);
    state = rule.state;
    entries.push({ state, revision });
  }
  return { kind: "fixture", entries: entries.reverse() };
}

export function reviewRetirement(data: AssetLookup, expected: number | null, fixture?: unknown): RetirementReview {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(data.id) || !validAssetLookup(data, data.id)) return { kind: "unknown" };
  const { record } = data;
  if (!record || !("generation" in record) || (expected !== null && record.generation !== expected)) {
    return { kind: "unknown" };
  }
  if (record.kind === "retired" && record.retiredAt <= data.asOf) {
    return { kind: "registry", retiredAt: record.retiredAt };
  }
  return fixtureHistory(data, fixture);
}
