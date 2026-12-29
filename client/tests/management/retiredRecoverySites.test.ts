import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ManagementSession, RetiredInstallation, RetiredPage,
} from "../../src/components/management/contracts.ts";
import { buildRetiredFilters, scopeRetiredPage } from "../../src/components/management/useRetiredInventory.ts";

const retiredAt = "2026-12-27T00:00:00Z";
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "account", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  fieldRecoverySupported: true,
  scopeRevision: "revision",
  syncedAt: retiredAt,
  scope: {
    sites: [{ id: "north", label: "북부" }, { id: "south", label: "남부" }],
    groups: [],
    os: [],
  },
};
const row = {
  id: "device-21",
  generation: 2,
  siteId: "north",
  retiredAt,
  events: [{ kind: "retired", generation: 2, siteId: "north", recordedAt: retiredAt }],
  recoveryAtRetirement: "pending",
} satisfies RetiredInstallation;
const page = {
  scopeRevision: session.scopeRevision,
  total: 21,
  items: [row],
  nextCursor: null,
  generation: 2,
  recovery: true,
  recoveryState: "pending",
} satisfies RetiredPage;
const south = { siteId: "south", pending: 20, confirmed: 2, unknown: 1 };
const aggregatePage = {
  ...page,
  recoverySites: [{ siteId: "north", pending: 1, confirmed: 0, unknown: 0 }, south],
} satisfies RetiredPage;
const cursors = [null, "second-page"];
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("retired filters include the final argument only with recovery enabled", () => {
  assert.deepEqual(buildRetiredFilters("pc", "north", "2026-12-26", "2026-12-27", "2", true, "pending", true), {
    q: "pc",
    site: "north",
    retiredFrom: "2026-12-26",
    retiredTo: "2026-12-27",
    generation: 2,
    recovery: true,
    recoveryState: "pending",
    recoverySites: true,
  });
  assert.deepEqual(buildRetiredFilters("", "", "", "", "", true, undefined, true), {
    q: "", site: null, recovery: true, recoverySites: true,
  });
  assert.deepEqual(buildRetiredFilters("", "", "", "", "", true, "pending"), {
    q: "", site: null, recovery: true, recoveryState: "pending",
  });
  assert.deepEqual(buildRetiredFilters("", "", "", ""), { q: "", site: null });
  assert.equal(buildRetiredFilters("", "", "", "", "", undefined, undefined, true), null);
  for (const invalid of [false, null, "1", 1]) {
    assert.equal(buildRetiredFilters("", "", "", "", "", true, undefined, invalid as true), null);
  }
});

test("scoped retired pages preserve aggregates for the whole result on a later page", () => {
  assert.deepEqual(scopeRetiredPage(aggregatePage, session, cursors, 2, true, "pending", true), {
    ok: true, data: aggregatePage,
  });
  assert.deepEqual(scopeRetiredPage(page, session, cursors, 2, true, "pending"), {
    ok: true, data: page,
  });
  assert.deepEqual(scopeRetiredPage(aggregatePage, session, [null], 2, true, "pending", true), unavailable);
});

test("scoped retired pages reject missing, unsolicited, malformed, or out-of-scope aggregates", () => {
  assert.deepEqual(scopeRetiredPage(page, session, cursors, 2, true, "pending", true), unavailable);
  assert.deepEqual(scopeRetiredPage(aggregatePage, session, cursors, 2, true, "pending"), unavailable);

  const invalid = {
    nullAggregate: null,
    invalidAggregateRow: [null],
    outsideScope: [aggregatePage.recoverySites[0], { ...south, siteId: "outside" }],
    wrongTotal: [aggregatePage.recoverySites[0], { ...south, pending: 19 }],
  };
  for (const [label, recoverySites] of Object.entries(invalid)) {
    const response = { ...page, recoverySites } as RetiredPage;
    assert.deepEqual(scopeRetiredPage(response, session, cursors, 2, true, "pending", true), unavailable, label);
  }

  const plain = { scopeRevision: session.scopeRevision, total: 0, nextCursor: null, items: [] };
  assert.deepEqual(scopeRetiredPage(plain, session, [null], undefined, undefined, undefined, true), unavailable);
});

test("scoped retired pages keep candidates even when the selected state has no matches", () => {
  const empty = { ...aggregatePage, recoveryState: "unknown", total: 0, items: [] } satisfies RetiredPage;
  for (const recoverySites of [[{ ...south, unknown: 0 }], []]) {
    const response = { ...empty, recoverySites };
    assert.deepEqual(scopeRetiredPage(response, session, [null], 2, true, "unknown", true), {
      ok: true, data: response,
    });
  }
});
