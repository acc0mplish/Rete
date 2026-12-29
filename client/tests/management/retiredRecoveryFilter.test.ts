import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ManagementSession, RetiredInstallation, RetiredPage, RetiredRecoveryState,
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
  scope: { sites: [{ id: "allowed", label: "사업장" }], groups: [], os: [] },
};
const row = {
  id: "device-21",
  generation: 2,
  siteId: "allowed",
  retiredAt,
  events: [{ kind: "retired", generation: 2, siteId: "allowed", recordedAt: retiredAt }],
} satisfies RetiredInstallation;
const cursors = [null, "second-page"];
const page = {
  scopeRevision: session.scopeRevision,
  total: 21,
  items: [row],
  nextCursor: null,
  generation: 2,
} satisfies RetiredPage;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const recoveryStates = ["pending", "confirmed", "unknown"] as const satisfies readonly RetiredRecoveryState[];

test("retired filters omit recovery keys when disabled and omit state for all recovery records", () => {
  assert.deepEqual(buildRetiredFilters("", "", "", ""), { q: "", site: null });
  assert.deepEqual(buildRetiredFilters("", "", "", "", "", true), {
    q: "", site: null, recovery: true,
  });
});

test("retired filters reject a state without recovery and reject invalid query combinations", () => {
  for (const state of recoveryStates) {
    assert.equal(buildRetiredFilters("", "", "", "", "", undefined, state), null, state);
  }
  assert.equal(buildRetiredFilters("", "", "", "", "", true, "other" as RetiredRecoveryState), null);
  assert.equal(buildRetiredFilters("", "", "", "", "02", true, "pending"), null);
  assert.equal(buildRetiredFilters("", "", "2026-12-28", "2026-12-27", "2", true, "pending"), null);
});

for (const state of recoveryStates) {
  test(`retired recovery state ${state} combines with search, site, dates, generation and a later page`, () => {
    const filters = buildRetiredFilters("device-21", "allowed", "2026-12-26", "2026-12-27", "2", true, state);
    assert.deepEqual(filters, {
      q: "device-21",
      site: "allowed",
      retiredFrom: "2026-12-26",
      retiredTo: "2026-12-27",
      generation: 2,
      recovery: true,
      recoveryState: state,
    });
    assert.ok(filters);
    const response = {
      ...page, recovery: true, recoveryState: state, items: [{ ...row, recoveryAtRetirement: state }],
    } satisfies RetiredPage;
    assert.deepEqual(
      scopeRetiredPage(response, session, cursors, filters.generation, filters.recovery, filters.recoveryState),
      { ok: true, data: response },
    );
  });
}

test("scoped retired pages require matching recovery echoes and row states", () => {
  const pendingRow = { ...row, recoveryAtRetirement: "pending" } satisfies RetiredInstallation;
  const allStatesPage = { ...page, recovery: true, items: [pendingRow] } satisfies RetiredPage;
  const filteredPage = { ...allStatesPage, recoveryState: "pending" } satisfies RetiredPage;

  assert.deepEqual(scopeRetiredPage(allStatesPage, session, cursors, 2, true), {
    ok: true, data: allStatesPage,
  });
  assert.deepEqual(scopeRetiredPage(filteredPage, session, cursors, 2, true), unavailable);
  assert.deepEqual(scopeRetiredPage(filteredPage, session, cursors, 2, undefined, "pending"), unavailable);

  const invalidPages = {
    missingStateEcho: allStatesPage,
    wrongStateEcho: { ...filteredPage, recoveryState: "unknown" },
    missingRecoveryEcho: { ...page, recoveryState: "pending", items: [pendingRow] },
    missingRowState: { ...filteredPage, items: [row] },
    wrongRowState: { ...filteredPage, items: [{ ...row, recoveryAtRetirement: "confirmed" }] },
  } satisfies Record<string, RetiredPage>;
  for (const [label, response] of Object.entries(invalidPages)) {
    assert.deepEqual(scopeRetiredPage(response, session, cursors, 2, true, "pending"), unavailable, label);
  }
});

test("retired recovery filtering preserves generation, pagination and site scope", () => {
  const response = {
    ...page, recovery: true, recoveryState: "confirmed",
    items: [{ ...row, recoveryAtRetirement: "confirmed" }],
  } satisfies RetiredPage;
  const invalidPages = {
    wrongGeneration: { ...response, generation: 3 },
    wrongRowGeneration: { ...response, items: [{ ...response.items[0], generation: 3 }] },
    wrongScopeRevision: { ...response, scopeRevision: "stale" },
    outOfScopeRow: { ...response, items: [{ ...response.items[0], siteId: "outside" }] },
    unexpectedNextCursor: { ...response, nextCursor: "third-page" },
  } satisfies Record<string, RetiredPage>;
  for (const [label, invalidPage] of Object.entries(invalidPages)) {
    assert.deepEqual(scopeRetiredPage(invalidPage, session, cursors, 2, true, "confirmed"), unavailable, label);
  }
  assert.deepEqual(scopeRetiredPage(response, session, [null], 2, true, "confirmed"), unavailable);

  const withOutsideEvent = {
    ...response,
    items: [{
      ...response.items[0],
      events: [...row.events, { ...row.events[0], siteId: "outside" }],
    }],
  } satisfies RetiredPage;
  assert.deepEqual(scopeRetiredPage(withOutsideEvent, session, cursors, 2, true, "confirmed"), {
    ok: true, data: response,
  });
});
