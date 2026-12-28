import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const read = inventory.listMemberScopes!;
const request = () => ({ scopeRevision: "synthetic-scope", signal: new AbortController().signal });
const base = { role: "viewer", siteId: null, member: null, cursor: null } as const;
const query = { ...base, unassigned: true } as const;
const row = { id: "viewer-00", label: "Lee A+B", role: "viewer", siteIds: [] } as const;
const page = {
  scopeRevision: "synthetic-scope", role: base.role, siteId: null, member: null,
  counts: { admin: 0, viewer: 1 }, items: [row], nextCursor: null,
};
const unassignedPage = { ...page, unassigned: true } as const;
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("member scopes adapter round-trips unassigned filters and pagination", async t => {
  const team = "support";
  const name = "A+B";
  const cursor = "cGFnZQ." + "A".repeat(43);
  const rows = Array.from({ length: 21 }, (_, index) => ({
    ...row, id: "viewer-" + String(index).padStart(2, "0"), teamIds: [team],
  }));
  const first = {
    ...unassignedPage, team, name, teams: [{ id: team, label: "Support" }],
    counts: { admin: 0, viewer: 21 }, items: rows.slice(0, 20), nextCursor: cursor,
  };
  const last = { ...first, items: rows.slice(20), nextCursor: null };
  const exact = { ...last, member: row.id, counts: page.counts, items: rows.slice(0, 1) };
  const context = request();
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => response);

  for (const [filters, body, extras] of [
    [{ ...query, team, name }, first, {}],
    [{ ...query, team, name, cursor }, last, { cursor }],
    [{ ...query, team, name, member: row.id }, exact, { member: row.id }],
  ] as const) {
    response = Response.json(body);
    assert.deepEqual(await read(filters, context), { ok: true, data: body });
    const call = fetch.mock.calls.at(-1);
    assert.ok(call);
    const [url, options] = call.arguments;
    const parsed = new URL(url, "https://example.invalid");
    assert.equal(parsed.pathname, "/api/management/member-scopes");
    assert.deepEqual([...parsed.searchParams].sort(),
      Object.entries({ role: "viewer", unassigned: "1", team, name, ...extras }).sort());
    assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), context.scopeRevision);
    assert.equal(options.signal, context.signal);
  }
});

test("member scopes adapter rejects invalid unassigned filters before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(unassignedPage));
  const context = request();
  for (const [description, overrides] of [
    ["explicit undefined", { unassigned: undefined }],
    ["false", { unassigned: false }],
    ["null", { unassigned: null }],
    ["numeric flag", { unassigned: 1 }],
    ["string flag", { unassigned: "1" }],
    ["all roles", { role: null }],
    ["admin role", { role: "admin" }],
    ["site", { siteId: "site-1" }],
    ["device only", { device: "device-1" }],
    ["generation only", { generation: 1 }],
    ["complete device target", { device: "device-1", generation: 1, siteId: "site-1" }],
    ["shared grant target", {
      device: "device-1", generation: 1, siteId: "site-1", team: "support",
      grant: "00000000-0000-4000-8000-000000000001",
    }],
  ] as const) {
    const malformed = { ...query, ...overrides } as unknown as MemberScopeQuery;
    assert.deepEqual(await read(malformed, context), invalidQuery, description);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("member scopes adapter requires an exact unassigned marker and unassigned viewer data", async t => {
  const context = request();
  let response = Response.json(unassignedPage);
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await read(query, context), { ok: true, data: unassignedPage });

  for (const [description, body] of [
    ["missing marker", page],
    ["false marker", { ...unassignedPage, unassigned: false }],
    ["string marker", { ...unassignedPage, unassigned: "1" }],
    ["numeric marker", { ...unassignedPage, unassigned: 1 }],
    ["assigned viewer", { ...unassignedPage, items: [{ ...row, siteIds: ["site-1"] }] }],
    ["admin count", { ...unassignedPage, counts: { admin: 1, viewer: 1 } }],
    ["admin row", { ...unassignedPage, items: [{ ...row, role: "admin", siteIds: null }] }],
  ] as const) {
    response = Response.json(body);
    assert.deepEqual(await read(query, context), unavailable, description);
  }
});

test("member scopes adapter preserves the legacy contract when unassigned is omitted", async t => {
  const context = request();
  const legacyQuery = { ...base, role: null };
  const legacyPage = {
    ...page, role: null, counts: { admin: 1, viewer: 2 },
    items: [
      { id: "admin-00", label: "Admin", role: "admin", siteIds: null },
      row,
      { ...row, id: "viewer-01", siteIds: ["site-1"] },
    ],
  };
  let response = Response.json(legacyPage);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => response);
  assert.deepEqual(await read(legacyQuery, context), { ok: true, data: legacyPage });
  assert.equal(fetch.mock.calls[0]?.arguments[0], "/api/management/member-scopes");

  response = Response.json({ ...legacyPage, unassigned: true });
  assert.deepEqual(await read(legacyQuery, context), unavailable);
});
