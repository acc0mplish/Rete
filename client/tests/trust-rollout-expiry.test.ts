import assert from "node:assert/strict";
import { test } from "node:test";
import { rolloutLifetimeMs } from "../src/components/management/trustRolloutExpiry.ts";
import type { TrustRolloutPage, TrustRolloutRow } from "../src/components/management/trustRolloutTypes.ts";

const asOf = "2026-12-29T00:03:00.000Z";
const emptyPage: TrustRolloutPage = {
  scopeRevision: "synthetic-scope",
  asOf,
  revision: null,
  counts: { target: 0, previous: 0, unexpected: 0, unreported: 0, stale: 0, suspended: 0, outage: 0 },
  total: 0,
  offset: 0,
  items: [],
};

function row(status: TrustRolloutRow["status"], receivedAt: string | null): TrustRolloutRow {
  return { id: status, site: "synthetic-site", generation: 1, status, receivedAt };
}

function snapshot(...items: TrustRolloutRow[]): TrustRolloutPage {
  const counts = { ...emptyPage.counts };
  for (const { status } of items) counts[status]++;
  return { ...emptyPage, revision: 1, counts, total: items.length, items };
}

test("caps empty and freshly received snapshots at 180 seconds", () => {
  assert.equal(rolloutLifetimeMs(emptyPage), 180_000);
  assert.equal(rolloutLifetimeMs(snapshot(row("target", asOf))), 180_000);
});

test("keeps an active row fresh through exactly 180 seconds", () => {
  assert.equal(rolloutLifetimeMs(snapshot(row("target", "2026-12-29T00:00:00.001Z"))), 2);
  assert.equal(rolloutLifetimeMs(snapshot(row("target", "2026-12-29T00:00:00.000Z"))), 1);
  assert.equal(rolloutLifetimeMs(snapshot(row("target", "2026-12-28T23:59:59.999Z"))), 0);
  assert.equal(rolloutLifetimeMs(snapshot(row("target", "2026-12-28T23:59:59.998Z"))), 0);
});

test("uses the earliest active expiry across the snapshot regardless of row order", () => {
  const active = ["target", "previous", "unexpected"] as const;
  for (const oldest of active) {
    const items = active.map(status => row(status, status === oldest ? "2026-12-29T00:01:00.000Z" : asOf));
    assert.equal(rolloutLifetimeMs(snapshot(...items)), 60_001);
    assert.equal(rolloutLifetimeMs(snapshot(...items.reverse())), 60_001);
  }
});

test("ignores timestamps on nonactive rows", () => {
  const page = snapshot(
    row("stale", "2026-12-28T23:59:59.999Z"),
    row("unreported", null),
    row("suspended", "invalid"),
    row("outage", "2026-12-29T00:03:00.001Z"),
  );
  assert.equal(rolloutLifetimeMs(page), 180_000);
});

test("caps aggregate counts without timestamps on the current page", () => {
  const page = {
    ...snapshot(row("stale", "2026-12-28T23:59:59.999Z")),
    counts: { ...emptyPage.counts, target: 20, stale: 1 },
    total: 21,
    offset: 20,
  };
  assert.equal(rolloutLifetimeMs(page), 180_000);
});

test("fails closed for invalid server or active receipt times", () => {
  assert.equal(rolloutLifetimeMs({ ...emptyPage, asOf: "2026-02-30T00:00:00.000Z" }), 0);
  for (const receivedAt of [null, "invalid", "2026-12-29T00:03:00.001Z"]) {
    assert.equal(rolloutLifetimeMs(snapshot(row("target", asOf), row("previous", receivedAt))), 0);
  }
});
