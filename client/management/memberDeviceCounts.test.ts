import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const read = inventory.listMemberScopes!;
const request = () => ({ scopeRevision: "scope", signal: new AbortController().signal });
const base = { role: null, siteId: null, member: null, cursor: null } as const;
const query = { ...base, deviceCounts: true } as const;
const admin = { id: "admin", label: "Admin", role: "admin", siteIds: null };
const viewer = { id: "assigned", label: "Assigned", role: "viewer", siteIds: ["east", "west"] };
const unassigned = { id: "unassigned", label: "Unassigned", role: "viewer", siteIds: [] };
const page = {
  scopeRevision: "scope", role: null, siteId: null, member: null,
  counts: { admin: 1, viewer: 2 }, items: [admin, viewer, unassigned], nextCursor: null,
};
const countedPage = {
  ...page, deviceCounts: true,
  items: [
    { ...admin, deviceCount: 9 },
    { ...viewer, deviceCount: 5 },
    { ...unassigned, deviceCount: 0 },
  ],
};
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const target = { siteId: "east", device: "device-1", generation: 1 };

test("member device counts serialize through inventory and compose with site, team and unassigned filters", async t => {
  const context = request();
  const team = "support";
  const teams = [{ id: team, label: "Support" }];
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => response);

  for (const [filters, body, params] of [
    [query, countedPage, {}],
    [
      { ...query, siteId: "east", team, name: "Assigned", devicePresence: "present" },
      {
        ...countedPage, siteId: "east", team, teams, name: "Assigned", devicePresence: "present",
        counts: { admin: 0, viewer: 1 },
        items: [{ ...viewer, teamIds: [team], deviceCount: 2 }],
      },
      { site: "east", team, name: "Assigned", devicePresence: "present" },
    ],
    [
      { ...query, role: "viewer", unassigned: true, devicePresence: "empty" },
      {
        ...countedPage, role: "viewer", unassigned: true, devicePresence: "empty",
        counts: { admin: 0, viewer: 1 }, items: [{ ...unassigned, deviceCount: 0 }],
      },
      { role: "viewer", unassigned: "1", devicePresence: "empty" },
    ],
  ] as const) {
    response = Response.json(body);
    assert.deepEqual(await read(filters, context), { ok: true, data: body });
    const [url, options] = fetch.mock.calls.at(-1)!.arguments;
    const parsed = new URL(url, "https://example.invalid");
    assert.equal(parsed.pathname, "/api/management/member-scopes");
    assert.deepEqual([...parsed.searchParams].sort(), Object.entries({ deviceCounts: "1", ...params }).sort());
    assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), context.scopeRevision);
    assert.equal(options.signal, context.signal);
  }
});

test("member device counts reject invalid flags and device targets before fetch", async t => {
  const context = request();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(countedPage));
  for (const deviceCounts of [undefined, false, null, 1, "1"]) {
    const malformed = { ...base, deviceCounts } as unknown as MemberScopeQuery;
    assert.deepEqual(await read(malformed, context), invalidQuery);
  }
  for (const devicePresence of [undefined, null, "", "all", ["empty", "present"]]) {
    const malformed = { ...query, devicePresence } as unknown as MemberScopeQuery;
    assert.deepEqual(await read(malformed, context), invalidQuery);
  }
  assert.deepEqual(await read({ ...base, devicePresence: "empty" }, context), invalidQuery);
  assert.deepEqual(await read({ ...query, role: null, unassigned: true, devicePresence: "present" }, context), invalidQuery);
  for (const filters of [
    { device: target.device },
    { generation: target.generation },
    { grant: "00000000-0000-4000-8000-000000000001" },
    target,
    { ...target, role: "viewer", team: "support", grant: "00000000-0000-4000-8000-000000000001" },
  ] as const) {
    assert.deepEqual(await read({ ...query, ...filters }, context), invalidQuery);
    assert.deepEqual(await read({ ...query, ...filters, devicePresence: "present" }, context), invalidQuery);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("member device presence requires the requested echo and matching rows", async t => {
  const context = request();
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  const filters = { ...query, devicePresence: "present" } as const;
  const body = {
    ...countedPage, devicePresence: "present",
    counts: { admin: 1, viewer: 1 }, items: countedPage.items.slice(0, 2),
  };
  response = Response.json(body);
  assert.deepEqual(await read(filters, context), { ok: true, data: body });
  assert.deepEqual(await read(query, context), unavailable);
  for (const forged of [
    { ...body, devicePresence: undefined },
    { ...body, devicePresence: "empty" },
    { ...body, items: [body.items[0], { ...viewer, deviceCount: 0 }] },
  ]) {
    response = Response.json(forged);
    assert.deepEqual(await read(filters, context), unavailable);
  }
  response = Response.json({ ...body, devicePresence: "empty" });
  assert.deepEqual(await read({ ...filters, devicePresence: "empty" }, context), unavailable);
});

test("unassigned and present member scopes require zero totals", async t => {
  const context = request();
  const filters = { ...query, role: "viewer", unassigned: true, devicePresence: "present" } as const;
  const body = {
    ...countedPage, role: "viewer", unassigned: true, devicePresence: "present",
    counts: { admin: 0, viewer: 0 }, items: [],
  };
  let response = Response.json(body);
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await read(filters, context), { ok: true, data: body });
  response = Response.json({ ...body, counts: { admin: 0, viewer: 1 } });
  assert.deepEqual(await read(filters, context), unavailable);
});

test("member device counts reject missing or forged response fields", async t => {
  const context = request();
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  for (const body of [
    { ...page, items: countedPage.items },
    { ...countedPage, deviceCounts: false },
    { ...countedPage, deviceCounts: 1 },
    { ...countedPage, items: [admin, ...countedPage.items.slice(1)] },
    ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, "5", null].map(deviceCount => ({
      ...countedPage, items: [countedPage.items[0], { ...viewer, deviceCount }, countedPage.items[2]],
    })),
    { ...countedPage, items: [...countedPage.items.slice(0, 2), { ...unassigned, deviceCount: 1 }] },
  ]) {
    response = Response.json(body);
    assert.deepEqual(await read(query, context), unavailable, JSON.stringify(body));
  }

  response = Response.json({ code: "invalid-query" }, { status: 400 });
  assert.deepEqual(await read(query, context), invalidQuery);
});

test("member scopes without device counts retain general and device-bound contracts", async t => {
  const context = request();
  let response = Response.json(page);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => response);
  assert.deepEqual(await read(base, context), { ok: true, data: page });
  assert.equal(fetch.mock.calls[0]?.arguments[0], "/api/management/member-scopes");
  for (const body of [
    { ...page, deviceCounts: true },
    { ...page, items: countedPage.items },
    countedPage,
  ]) {
    response = Response.json(body);
    assert.deepEqual(await read(base, context), unavailable);
  }

  const devicePage = {
    ...page, ...target, counts: { admin: 1, viewer: 1 }, items: [admin, { ...viewer, siteIds: ["east"] }],
  };
  const deviceQuery = { ...base, ...target };
  response = Response.json(devicePage);
  assert.deepEqual(await read(deviceQuery, context), { ok: true, data: devicePage });
  const url = new URL(fetch.mock.calls.at(-1)!.arguments[0], "https://example.invalid");
  assert.deepEqual([...url.searchParams].sort(), [["device", "device-1"], ["generation", "1"], ["site", "east"]]);
  response = Response.json({ ...devicePage, deviceCounts: true });
  assert.deepEqual(await read(deviceQuery, context), unavailable);
  response = Response.json({ ...devicePage, devicePresence: "present" });
  assert.deepEqual(await read(deviceQuery, context), unavailable);
});
