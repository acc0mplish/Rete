import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  RetiredPage, RetiredQuery, RetiredRecoveryState,
} from "../../src/components/management/contracts.ts";
import { retiredDrill } from "../../src/components/management/retiredDrill.ts";

type Filters = Omit<RetiredQuery, "cursor">;

const filters = Object.freeze({
  q: "pc-17",
  site: null,
  generation: 2,
  retiredFrom: "2026-12-01",
  retiredTo: "2026-12-27",
  recovery: true,
  recoverySites: true,
  recoveryState: "confirmed",
} satisfies Filters);
const site = Object.freeze({ siteId: "site-a", pending: 2, confirmed: 3, unknown: 1 });
const otherSite = Object.freeze({ siteId: "site-b", pending: 0, confirmed: 1, unknown: 0 });
const rows = Object.freeze([site, otherSite]) satisfies NonNullable<RetiredPage["recoverySites"]>;

test("retiredDrill returns fresh cursor-free filters for each positive recovery state", () => {
  const draft = Object.freeze({
    recoveryState: filters.recoveryState,
    recoverySites: filters.recoverySites,
    recovery: filters.recovery,
    retiredTo: filters.retiredTo,
    retiredFrom: filters.retiredFrom,
    generation: filters.generation,
    site: filters.site,
    q: filters.q,
  });

  for (const state of ["pending", "confirmed", "unknown"] satisfies RetiredRecoveryState[]) {
    const result = retiredDrill(filters, draft, rows, site.siteId, state);
    assert.deepEqual(result, { ...filters, site: site.siteId, recoveryState: state });
    assert.notStrictEqual(result, filters);
    assert.notStrictEqual(result, draft);
  }

  const scoped = Object.freeze({ ...filters, site: site.siteId });
  const sameSelection = retiredDrill(scoped, scoped, [site], site.siteId, "confirmed");
  assert.deepEqual(sameSelection, scoped);
  assert.notStrictEqual(sameSelection, scoped);
});

test("retiredDrill blocks an invalid draft or an unapplied change to any filter", () => {
  const changes: Partial<Filters> = {
    q: "pc-18",
    site: site.siteId,
    generation: 3,
    retiredFrom: "2026-12-02",
    retiredTo: "2026-12-28",
    recoveryState: "pending",
    recovery: undefined,
    recoverySites: undefined,
  };

  assert.equal(retiredDrill(filters, null, rows, site.siteId, "pending"), null);
  for (const [field, value] of Object.entries(changes)) {
    const draft = { ...filters, [field]: value };
    assert.equal(retiredDrill(filters, draft, rows, site.siteId, "pending"), null, field);
  }
});

test("retiredDrill requires recovery and site aggregation to be explicitly enabled", () => {
  const { recovery, recoverySites, ...base } = filters;
  for (const unauthorized of [base, { ...base, recovery }, { ...base, recoverySites }]) {
    assert.equal(retiredDrill(unauthorized, unauthorized, rows, site.siteId, "pending"), null);
  }

  for (const flag of ["recovery", "recoverySites"]) {
    for (const value of [false, 1]) {
      const unauthorized = { ...filters, [flag]: value };
      assert.equal(retiredDrill(unauthorized, unauthorized, rows, site.siteId, "pending"),
        null, `${flag}=${value}`);
    }
  }
});

test("retiredDrill cannot switch away from an applied site restriction", () => {
  const scoped = { ...filters, site: site.siteId };
  assert.equal(retiredDrill(scoped, scoped, rows, otherSite.siteId, "confirmed"), null);
});

test("retiredDrill requires the target row and a positive count for the requested state", () => {
  assert.equal(retiredDrill(filters, filters, [], site.siteId, "pending"), null);
  assert.equal(retiredDrill(filters, filters, [otherSite], site.siteId, "confirmed"), null);
  assert.equal(retiredDrill(filters, filters, rows, otherSite.siteId, "pending"), null);
});
