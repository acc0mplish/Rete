import assert from "node:assert/strict";
import { test } from "node:test";
import { clientQuery, matchesAssignmentPage } from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const filters: ClientFilters = {
  q: "PC", site: "site1", group: null, os: "macos", status: null, sort: { by: "name", direction: "asc" },
};
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const withoutAssignments = {
  id: "pc1", name: "PC", alias: null, site: { id: "site1", label: "Site" },
  os: "macos", version: "1.0.0", lastReportAt: null, reportState: "never-reported",
} as const;
const assigned: DeviceRow = {
  ...withoutAssignments, group: { id: "g1", label: "Group", siteId: "site1" }, owner: "Owner", tags: ["tag"],
};
const page: ClientPage = {
  asOf: "2026-12-27T00:00:00Z", scopeRevision: request.scopeRevision, collection: [],
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 1, pending: 0 },
  planned: 0, total: 1, items: [assigned], nextCursor: null,
};

test("assignment gap matching requires explicit missing assignments", () => {
  const gaps = [
    ["group", { ...assigned, group: null }],
    ["owner", { ...assigned, owner: null }],
    ["tags", { ...assigned, tags: [] }],
  ] as const;
  for (const [assignmentGap, row] of gaps) {
    const filtered = { ...page, assignmentGap, items: [row] };
    assert.equal(matchesAssignmentPage({ assignmentGap }, filtered), true);
    assert.equal(matchesAssignmentPage({ assignmentGap }, { ...filtered, items: [assigned] }), false);
    assert.equal(matchesAssignmentPage({ assignmentGap }, {
      ...filtered, items: [withoutAssignments as DeviceRow],
    }), false);
  }
  const any = { ...page, assignmentGap: "any", items: gaps.map(([, row]) => row) } as const;
  assert.equal(matchesAssignmentPage({ assignmentGap: "any" }, any), true);
  assert.equal(matchesAssignmentPage({ assignmentGap: "any" }, { ...any, items: [assigned] }), false);
  assert.equal(matchesAssignmentPage({ assignmentGap: "any" }, { ...any, items: [withoutAssignments as DeviceRow] }), false);
});

test("inventory sends assignmentGap and fails closed on invalid pages after scope checks", async t => {
  const filtered = { ...page, assignmentGap: "group", items: [{ ...assigned, group: null }] } as const;
  let payload: unknown = filtered;
  let status = 200;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload, { status }));
  const query = clientQuery({ ...filters, assignmentGap: "group" }, "opaque+/=", 25);
  assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: filtered });
  const url = new URL(fetch.mock.calls[0].arguments[0], "https://rete.invalid");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    q: "PC", sort: "name", direction: "asc", limit: "25", site: "site1", os: "macos",
    cursor: "opaque+/=", assignmentGap: "group",
  });

  const unavailable = { ok: false, error: { status: 503, code: "unavailable", assignmentMismatch: true } };
  for (payload of [
    page, { ...filtered, assignmentGap: "owner" }, { ...filtered, planned: 1 },
    { ...filtered, items: [filtered.items[0], assigned] }, { ...filtered, items: [null] },
  ]) {
    assert.deepEqual(await inventory.listClients(query, request), unavailable);
  }

  const reset = clientQuery({ ...filters, assignmentGap: null }, null, 25);
  assert.equal(Object.hasOwn(reset, "assignmentGap"), false);
  for (payload of [filtered, { ...page, assignmentGap: null }]) {
    assert.deepEqual(await inventory.listClients(reset, request), unavailable);
  }
  payload = { ...page, planned: 2 };
  assert.deepEqual(await inventory.listClients({ ...reset, assignmentGap: null }, request), { ok: true, data: payload });
  const resetUrl = new URL(fetch.mock.calls.at(-1)!.arguments[0], "https://rete.invalid");
  assert.equal(resetUrl.searchParams.has("assignmentGap"), false);

  payload = { ...page, scopeRevision: "other" };
  assert.deepEqual(await inventory.listClients(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
  for (const [errorStatus, code] of [[401, "unauthenticated"], [403, "no-membership"]] as const) {
    status = errorStatus;
    payload = { code };
    assert.deepEqual(await inventory.listClients(query, request), { ok: false, error: { status, code } });
  }
});
