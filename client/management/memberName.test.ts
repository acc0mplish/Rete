import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopePage, MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const read = inventory.listMemberScopes!;
const scopeRevision = "synthetic-scope";
const name = "한".normalize("NFD") + " a+b&[x]";
const label = "합성 한 A+B&[X] 구성원";
const siteId = "synthetic-site";
const team = "synthetic-team";
const binding = { device: "synthetic-device", generation: 7 };
const base = { role: "viewer", siteId, member: null, cursor: null } as const;
const query = { ...base, ...binding, team, name };
const row = { id: "viewer-00", label, role: "viewer", siteIds: [siteId] } as const;
const teams = [{ id: team, label: "합성 팀" }];
const page = {
  scopeRevision, role: base.role, siteId, member: null, name, team, ...binding, teams,
  counts: { admin: 0, viewer: 1 }, items: [{ ...row, teamIds: [team] }], nextCursor: null,
} satisfies MemberScopePage;
const invalidQuery = { ok: false, error: { status: 400, code: "invalid-query" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("member name adapter round-trips the original name with team, device and pagination", async t => {
  const rows = Array.from({ length: 21 }, (_, index) => ({
    ...row, teamIds: [team], id: "viewer-" + String(index).padStart(2, "0"),
  }));
  const cursor = "cGFnZQ." + "A".repeat(43);
  const counts = { admin: 2, viewer: 21 };
  const first = { ...page, counts, items: rows.slice(0, 20), nextCursor: cursor };
  const last = { ...page, counts, items: rows.slice(20) };
  let response = Response.json(first);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => response);
  const request = { scopeRevision, signal: new AbortController().signal };

  assert.deepEqual(await read(query, request), { ok: true, data: first });
  response = Response.json(last);
  assert.deepEqual(await read({ ...query, cursor }, request), { ok: true, data: last });

  const expected = { role: "viewer", site: siteId, name, team, device: binding.device, generation: "7" };
  const [firstCall, nextCall] = fetch.mock.calls;
  assert.ok(firstCall && nextCall);
  const [firstUrl, firstOptions] = firstCall.arguments;
  const [nextUrl, nextOptions] = nextCall.arguments;
  assert.ok(typeof firstUrl === "string" && typeof nextUrl === "string");
  for (const [url, options] of [[firstUrl, firstOptions], [nextUrl, nextOptions]] as const) {
    assert.ok(options);
    assert.equal(url.split("?")[0], "/api/management/member-scopes");
    assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), scopeRevision);
    assert.equal(options.signal, request.signal);
  }
  assert.deepEqual([...new URLSearchParams(firstUrl.split("?")[1])].sort(),
    Object.entries(expected).sort());
  assert.deepEqual([...new URLSearchParams(nextUrl.split("?")[1])].sort(),
    Object.entries({ ...expected, cursor }).sort());

  response = Response.json({ code: "cursor-expired" }, { status: 400 });
  assert.deepEqual(await read({ ...query, cursor }, request), {
    ok: false, error: { status: 400, code: "cursor-expired" },
  });
});

test("member name adapter rejects invalid names before fetching", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  const request = { scopeRevision, signal: new AbortController().signal };
  for (const invalid of [null, 7, "", " ", " a", "a ", "a\u0000b", "a\u0085b",
    "a\uD800b", "a\uDC00b", "a\uFFFDb", "a".repeat(81), "😀".repeat(40) + "a"]) {
    const filters = { ...query, name: invalid } as MemberScopeQuery;
    assert.deepEqual(await read(filters, request), invalidQuery, JSON.stringify(invalid));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("member name adapter rejects mismatched echoes, labels and intersections", async t => {
  const { name: _name, ...withoutName } = page;
  const [item] = page.items;
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => response);
  const request = { scopeRevision, signal: new AbortController().signal };
  const filters = { ...query, member: row.id };
  const exact = { ...page, member: row.id };

  response = Response.json(exact);
  assert.deepEqual(await read(filters, request), { ok: true, data: exact });
  for (const [description, body] of [
    ["missing echo", { ...withoutName, member: row.id }],
    ["normalized echo", { ...exact, name: name.normalize("NFC") }],
    ["case-changed echo", { ...exact, name: name.toUpperCase() }],
    ["non-string echo", { ...exact, name: null }],
    ["nonmatching label", { ...exact, items: [{ ...item, label: "합성 한 AAAB&X 구성원" }] }],
    ["member mismatch", { ...exact, items: [{ ...item, id: "other-member" }] }],
    ["team mismatch", { ...exact, items: [{ ...item, teamIds: [] }] }],
    ["site mismatch", { ...exact, items: [{ ...item, siteIds: ["other-site"] }] }],
    ["device mismatch", { ...exact, device: "other-device" }],
    ["generation mismatch", { ...exact, generation: 8 }],
  ] as const) {
    response = Response.json(body);
    assert.deepEqual(await read(filters, request), unavailable, description);
  }

  response = Response.json({ ...exact, scopeRevision: "different-scope" });
  assert.deepEqual(await read(filters, request), {
    ok: false, error: { status: 403, code: "forbidden" },
  });
});

test("member name adapter preserves all four legacy request and response shapes", async t => {
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => response);
  const request = { scopeRevision, signal: new AbortController().signal };
  const legacy = {
    scopeRevision, role: base.role, siteId, member: row.id,
    counts: page.counts, items: [row], nextCursor: null,
  };
  const withTeam = { team, teams, items: page.items };
  for (const [filters, body, params] of [
    [{}, legacy, {}],
    [{ team }, { ...legacy, ...withTeam }, { team }],
    [binding, { ...legacy, ...binding }, { device: binding.device, generation: "7" }],
    [{ ...binding, team }, { ...legacy, ...binding, ...withTeam },
      { device: binding.device, generation: "7", team }],
  ] as const) {
    const legacyQuery = { ...base, member: row.id, ...filters };
    response = Response.json(body);
    assert.deepEqual(await read(legacyQuery, request), { ok: true, data: body });
    const url = fetch.mock.calls.at(-1)?.arguments[0];
    assert.ok(typeof url === "string");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(url.split("?")[1])),
      { role: base.role, site: siteId, member: row.id, ...params });

    response = Response.json({ ...body, name });
    assert.deepEqual(await read(legacyQuery, request), unavailable);
  }
});

test("member name adapter forwards cancellation and preserves authorization failures", async t => {
  let controller = new AbortController();
  let response = Response.json(page);
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, options: RequestInit) => {
    assert.equal(options.signal, controller.signal);
    controller.abort();
    return response;
  });
  const request = () => read(query, { scopeRevision, signal: controller.signal });

  controller.abort();
  await assert.rejects(request(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 0);

  controller = new AbortController();
  await assert.rejects(request(), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
  const options = fetch.mock.calls[0]?.arguments[1];
  assert.ok(options);
  assert.equal(options.signal, controller.signal);

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    response = new Response(null, { status });
    assert.deepEqual(await request(), { ok: false, error: { status, code } });
  }
});
