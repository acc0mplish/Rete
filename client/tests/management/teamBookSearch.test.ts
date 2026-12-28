import assert from "node:assert/strict";
import { test } from "node:test";
import { searchShares, type ShareFilters, type ShareRows } from "../../src/components/management/teamBookSearch.ts";

const asOf = "2026-12-28T00:00:00.000Z";
const all: ShareFilters = { query: "", team: "", site: "", soon: false };

function share(grantId: string, offset: number, overrides: Partial<ShareRows[number]> = {}) {
  return Object.freeze({
    grantId,
    teamId: "Team-Z",
    teamLabel: "합성 팀",
    id: "Synthetic-Device",
    siteId: "Site-Z",
    generation: 1,
    expiresAt: new Date(Date.parse(asOf) + offset).toISOString(),
    ...overrides,
  });
}

test("sorts by expiry without mutating rows and counts shares separately from devices", () => {
  const late = share("late", 900_001);
  const boundary = share("boundary", 900_000);
  const now = share("now", 0);
  const early = share("early", 1);
  const tied = share("tied", 1, { id: "Synthetic-Other" });
  const expired = share("expired", -1);
  const rows = Object.freeze([late, boundary, now, early, tied, expired]);

  const result = searchShares(rows, asOf, all);
  assert.deepEqual(result.items, [expired, now, early, tied, boundary, late]);
  assert.equal(result.devices, 2);
  assert.equal(result.expiring, 3);
  assert.deepEqual(rows, [late, boundary, now, early, tied, expired]);

  const soon = searchShares(rows, asOf, { ...all, soon: true });
  assert.deepEqual(soon.items, [early, tied, boundary]);
  assert.equal(soon.devices, 2);
  assert.equal(soon.expiring, 3);
});

test("intersects filters and derives code-unit sorted options from all input rows", () => {
  const spaced = { teamId: " Team-Z ", siteId: " Site-Z " };
  const match = share("match", 1, spaced);
  const rows = [
    share("other-team", 1, { siteId: spaced.siteId }),
    share("other-site", 1, { teamId: spaced.teamId }),
    share("other-device", 1, { ...spaced, id: "Synthetic-Other" }),
    share("outside-window", 900_001, spaced),
    share("lowercase", 1, { teamId: "team-a", siteId: "site-a" }),
    match,
  ];
  const filters = { ...all, query: "  tic-dEv  ", team: spaced.teamId, site: spaced.siteId, soon: true };
  const result = searchShares(rows, asOf, filters);
  assert.deepEqual(result, {
    items: [match],
    devices: 1,
    expiring: 1,
    teams: [" Team-Z ", "Team-Z", "team-a"].map((id) => ({ id, label: "합성 팀" })),
    sites: [" Site-Z ", "Site-Z", "site-a"],
  });

  for (const changed of [{ team: " team-z " }, { site: " site-z " }, { team: " " }, { site: " " }]) {
    assert.deepEqual(searchShares(rows, asOf, { ...filters, ...changed }), {
      ...result, items: [], devices: 0, expiring: 0,
    });
  }
  assert.equal(searchShares(rows, asOf, { ...all, query: "   " }).items.length, rows.length);
});

test("counts distinct team IDs per site, device and generation even when labels match", () => {
  const first = share("first", 5);
  const second = share("second", 1, { teamId: "Team-A" });
  const duplicate = share("duplicate", 1);
  const newGeneration = share("generation", 2, { generation: 2 });
  const otherSite = share("site", 3, { siteId: "Site-A" });
  const otherDevice = share("device", 4, { id: "Synthetic-Other" });
  const repeatedDevice = share("device-repeat", 4, { id: otherDevice.id });
  // Joining fields with this separator would give the two tuples the same key.
  const left = share("left", 6, { siteId: "A:B", id: "C" });
  const right = share("right", 7, { siteId: "A", id: "B:C", teamId: "Team-A" });
  const original = [
    first, second, duplicate, newGeneration, otherSite, otherDevice, repeatedDevice, left, right,
  ];
  const rows = Object.freeze([...original]);

  assert.deepEqual(searchShares(rows, asOf, { ...all, coverage: "multiple" }).items, [
    second, duplicate, first,
  ]);
  assert.deepEqual(searchShares(rows, asOf, { ...all, coverage: "single" }).items, [
    newGeneration, otherSite, otherDevice, repeatedDevice, left, right,
  ]);
  assert.deepEqual(searchShares(rows, asOf, all).items, [
    second, duplicate, newGeneration, otherSite, otherDevice, repeatedDevice, first, left, right,
  ]);
  assert.deepEqual(rows, original);
});

test("intersects coverage with existing filters and keeps options from all visible rows", () => {
  const match = share("match", 1);
  const single = share("single", 1, { id: "Synthetic-Device-single" });
  const otherDevice = share("device", 1, { id: "Synthetic-Other" });
  const otherSite = share("site", 1, { siteId: "Site-A" });
  const late = share("late", 900_001, { generation: 2 });
  const rows = [match, single, otherDevice, otherSite, late,
    ...[match, otherDevice, otherSite, late].map((row) => ({
      ...row, grantId: `${row.grantId}-partner`, teamId: "Team-A",
    })),
    share("extra-option", 1, { teamId: "team-c", siteId: "site-c" }),
  ];
  const filters: ShareFilters = {
    query: " tic-dEv ", team: "Team-Z", site: "Site-Z", soon: true, coverage: "multiple",
  };
  const result = searchShares(rows, asOf, filters);
  assert.deepEqual(result, {
    items: [match],
    devices: 1,
    expiring: 1,
    teams: ["Team-A", "Team-Z", "team-c"].map((id) => ({ id, label: "합성 팀" })),
    sites: ["Site-A", "Site-Z", "site-c"],
  });
  assert.deepEqual(searchShares(rows, asOf, { ...filters, coverage: "single" }), {
    ...result, items: [single],
  });
});

test("returns empty results and options for an empty snapshot", () => {
  assert.deepEqual(searchShares([], asOf, all), {
    items: [], devices: 0, expiring: 0, teams: [], sites: [],
  });
});
