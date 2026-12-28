import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamBookPage } from "../../src/components/management/contracts.ts";
import {
  filterDeviceShares,
  isShareDue,
  type DeviceShareFilter,
} from "../../src/components/management/deviceShares.ts";

const asOf = "2026-12-28T00:00:00.000Z";
const all: DeviceShareFilter = { query: "", soon: false };

function share(teamId: string, offset: number, teamLabel = teamId): TeamBookPage["items"][number] {
  return Object.freeze({
    grantId: `synthetic-${teamId}`,
    teamId,
    teamLabel,
    id: "Synthetic-Device",
    siteId: "Synthetic-Site",
    generation: 1,
    expiresAt: new Date(Date.parse(asOf) + offset).toISOString(),
  });
}

test("matches trimmed, case-insensitive team ID or label and intersects the soon filter", () => {
  const byId = share("Team-LAB", 1, "Bench");
  const byLabel = share("Team-Field", 2, "Remote Lab");
  const outsideWindow = share("Team-Core", 900_001, "Lab Support");
  const unrelated = share("Team-Desk", 3, "Office");
  const rows = [outsideWindow, unrelated, byLabel, byId];
  const filter = { query: "  lAb  ", soon: false };

  assert.deepEqual(filterDeviceShares(rows, asOf, filter), {
    items: [byId, byLabel, outsideWindow],
    expiring: 3,
  });
  assert.deepEqual(filterDeviceShares(rows, asOf, { ...filter, soon: true }), {
    items: [byId, byLabel],
    expiring: 3,
  });
  assert.deepEqual(filterDeviceShares(rows, asOf, { query: "missing", soon: true }), {
    items: [],
    expiring: 3,
  });
  assert.deepEqual(filterDeviceShares(rows, asOf, { ...all, query: "   " }), {
    items: [byId, byLabel, unrelated, outsideWindow],
    expiring: 3,
  });
});

test("uses snapshot time with an exclusive lower and inclusive fifteen-minute upper bound", () => {
  const expired = share("expired", -1);
  const atSnapshot = share("at-snapshot", 0);
  const first = share("first", 1);
  const last = share("last", 900_000);
  const later = share("later", 900_001);

  for (const row of [expired, atSnapshot, later]) {
    assert.equal(isShareDue(row.expiresAt, asOf), false, row.teamId);
  }
  for (const row of [first, last]) {
    assert.equal(isShareDue(row.expiresAt, asOf), true, row.teamId);
  }
  assert.deepEqual(
    filterDeviceShares([later, last, atSnapshot, expired, first], asOf, { ...all, soon: true }),
    { items: [first, last], expiring: 2 },
  );
});

test("sorts by expiry then by team ID code units without changing frozen input", () => {
  const lower = share("team-A", 1000);
  const upper = share("Team-Z", 1000);
  const early = share("Team-Early", 999);
  const rows = Object.freeze([lower, upper, early]);

  assert.deepEqual(filterDeviceShares(rows, asOf, all), {
    items: [early, upper, lower],
    expiring: 3,
  });
  assert.deepEqual(rows, [lower, upper, early]);
});

test("returns an empty result for an empty snapshot", () => {
  assert.deepEqual(filterDeviceShares([], asOf, all), { items: [], expiring: 0 });
});
