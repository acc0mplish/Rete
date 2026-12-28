import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopeItem, MemberScopePage, MemberScopeQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";
import { memberScopesPath, validMemberScopePage } from "./memberScopes.ts";

const query: MemberScopeQuery = { role: null, siteId: " 서울 + & 본사 ", member: null, cursor: null };
const admin: MemberScopeItem = { id: "admin", label: " 운영 관리자 ", role: "admin", siteIds: null };
const viewer: MemberScopeItem = { id: "Viewer", label: "조회자", role: "viewer", siteIds: [query.siteId!] };
const page: MemberScopePage = {
  scopeRevision: "scope", role: null, siteId: query.siteId, member: null,
  counts: { admin: 1, viewer: 1 }, items: [admin, viewer], nextCursor: null,
};
const cursor = "cGFnZQ." + "A".repeat(43);

test("member scopes round-trips site IDs and encodes optional filters", () => {
  const path = memberScopesPath({ ...query, role: "viewer", member: viewer.id, cursor });
  assert.ok(path?.startsWith("/member-scopes?"));
  assert.deepEqual(Object.fromEntries(new URLSearchParams(path!.split("?")[1])), {
    role: "viewer", site: query.siteId, member: viewer.id, cursor,
  });
  assert.equal(memberScopesPath({ ...query, siteId: null }), "/member-scopes");
  assert.equal(memberScopesPath({ ...query, siteId: " " }), null);
  assert.equal(memberScopesPath({ ...query, member: "viewer&role=admin" }), null);
});

const grant = "d9428888-122b-4c38-89f1-356b54c38fcd";
const deviceTeamQuery = { ...query, role: "viewer", device: "device-1", generation: 2, team: "team-1" } as const;
const grantQuery = { ...deviceTeamQuery, grant };
const sharedPage = {
  ...page, role: deviceTeamQuery.role, device: deviceTeamQuery.device,
  generation: deviceTeamQuery.generation, team: deviceTeamQuery.team,
  teams: [{ id: deviceTeamQuery.team, label: "팀" }],
  items: [{ ...viewer, teamIds: [deviceTeamQuery.team] }],
};
const grantedPage = { ...sharedPage, grant };

test("member scopes appends grant after existing filters on each page", () => {
  for (const pageCursor of [null, cursor]) {
    const existingPath = memberScopesPath({ ...deviceTeamQuery, cursor: pageCursor });
    const cursorParam = pageCursor === null ? "" : `&cursor=${cursor}`;
    assert.equal(existingPath,
      `/member-scopes?role=viewer&site=+%EC%84%9C%EC%9A%B8+%2B+%26+%EB%B3%B8%EC%82%AC+${cursorParam}&device=device-1&generation=2&team=team-1`);
    assert.equal(memberScopesPath({ ...grantQuery, cursor: pageCursor }), `${existingPath}&grant=${grant}`);
  }
});

test("member scopes rejects malformed grant queries and unknown request keys", () => {
  const invalidOverrides = [
    { grant: undefined }, { grant: null }, { grant: grant.toUpperCase() }, { grant: `${grant}\n` },
    { grant: grant.replace("4c38", "1c38") }, { grant: grant.replace("89f1", "79f1") },
    { role: "admin" }, { role: null }, { team: "*" }, { team: "~" }, { team: undefined },
    { device: undefined, generation: undefined }, { generation: 0 }, { siteId: null },
    { member: viewer.id }, { name: "조회자" }, { name: undefined }, { extra: true },
  ];
  for (const overrides of invalidOverrides) {
    const invalid = { ...grantQuery, ...overrides } as MemberScopeQuery;
    assert.equal(memberScopesPath(invalid), null, Object.keys(overrides).join(", "));
  }
  const extraFilter = { ...query, extra: undefined };
  assert.equal(memberScopesPath(extraFilter), null);
  assert.equal(validMemberScopePage(page, extraFilter), false);
});

test("member scopes requires the exact grant echo only for grant queries", () => {
  assert.equal(validMemberScopePage(sharedPage, deviceTeamQuery), true);
  assert.equal(validMemberScopePage(grantedPage, grantQuery), true);
  assert.equal(validMemberScopePage(grantedPage, deviceTeamQuery), false);
  assert.equal(validMemberScopePage(sharedPage, grantQuery), false);
  assert.equal(validMemberScopePage({ ...grantedPage, grant: grant.replace(/^d/, "e") }, grantQuery), false);
  assert.equal(validMemberScopePage({ ...grantedPage, grant: null }, grantQuery), false);
  assert.equal(validMemberScopePage({ ...grantedPage, extra: true }, grantQuery), false);
});

test("member scopes requests coverage only for valid grants and validates adapter responses", async t => {
  const coverage = { total: 6, otherSites: 2, unassigned: 3 };
  const coveredPage = { ...grantedPage, coverage };
  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
  let responseBody: unknown;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) =>
    Response.json(responseBody));
  const read = (filters: MemberScopeQuery) => inventory.listMemberScopes!(filters, {
    scopeRevision: page.scopeRevision, signal: new AbortController().signal,
  });
  const cases = [
    { filters: grantQuery, body: coveredPage, accepted: true, header: "1" },
    { filters: grantQuery, body: grantedPage, accepted: true, header: "1" },
    { filters: grantQuery, body: { ...grantedPage, coverage: { ...coverage, total: 7 } }, accepted: false, header: "1" },
    { filters: grantQuery, body: { ...grantedPage, coverage: { ...coverage, extra: 0 } }, accepted: false, header: "1" },
    { filters: deviceTeamQuery, body: sharedPage, accepted: true, header: null },
    { filters: deviceTeamQuery, body: { ...sharedPage, coverage }, accepted: false, header: null },
    { filters: query, body: { ...page, coverage }, accepted: false, header: null },
  ];
  for (const [index, { filters, body, accepted, header }] of cases.entries()) {
    responseBody = body;
    assert.deepEqual(await read(filters), accepted ? { ok: true, data: body } : unavailable, `case ${index + 1}`);
    const [url, options] = fetch.mock.calls[index]!.arguments;
    assert.equal(url, "/api/management" + memberScopesPath(filters));
    assert.equal(new Headers(options.headers).get("X-Rete-Share-Coverage"), header);
  }
  assert.deepEqual(await read({ ...grantQuery, grant: "invalid" }), {
    ok: false, error: { status: 400, code: "invalid-query" },
  });
  assert.equal(fetch.mock.callCount(), cases.length);
});

test("member scopes checks exact keys, echoed filters, ordering and viewer site scope", () => {
  assert.equal(validMemberScopePage(page, query), true);
  const allSites = { ...query, siteId: null };
  assert.equal(validMemberScopePage({
    ...page, siteId: null, items: [admin, { ...viewer, siteIds: [] }],
  }, allSites), true);
  for (const invalid of [
    { ...page, extra: true },
    { ...page, siteId: query.siteId!.trim() },
    { ...page, member: admin.id },
    { ...page, role: "viewer" },
    { ...page, counts: { ...page.counts, extra: 0 } },
    { ...page, counts: { admin: Number.MAX_SAFE_INTEGER, viewer: 1 } },
    { ...page, items: [viewer, admin] },
    { ...page, items: [admin, { ...viewer, id: admin.id }] },
    { ...page, items: [{ ...admin, siteIds: [] }, viewer] },
    { ...page, items: [admin, { ...viewer, siteIds: null }] },
    { ...page, items: [admin, { ...viewer, siteIds: [] }] },
    { ...page, items: [admin, { ...viewer, siteIds: ["other"] }] },
    { ...page, items: [admin, { ...viewer, siteIds: [query.siteId, query.siteId] }] },
    { ...page, items: [admin, { ...viewer, siteIds: ["z", query.siteId] }] },
    { ...page, items: [admin, { ...viewer, extra: "synthetic" }] },
  ]) {
    assert.equal(validMemberScopePage(invalid, query), false, JSON.stringify(invalid));
  }
});

test("member scopes checks member counts, selected-role counts and pagination", () => {
  const memberQuery = { ...query, role: "viewer", member: admin.id } as const;
  const empty = {
    ...page, role: "viewer", member: admin.id, counts: { admin: 1, viewer: 0 }, items: [],
  };
  assert.equal(validMemberScopePage(empty, memberQuery), true);
  assert.equal(validMemberScopePage({ ...empty, counts: { admin: 2, viewer: 0 } }, memberQuery), false);
  assert.equal(validMemberScopePage({ ...empty, items: [viewer] }, memberQuery), false);
  assert.equal(validMemberScopePage({ ...empty, nextCursor: cursor }, memberQuery), false);

  const rows = Array.from({ length: 20 }, (_, index) => ({
    ...viewer, id: "viewer-" + String(index).padStart(2, "0"),
  }));
  const viewerQuery = { ...query, role: "viewer" } as const;
  const first = {
    ...page, role: "viewer", counts: { admin: 1, viewer: 21 }, items: rows, nextCursor: cursor,
  };
  const next = { ...viewerQuery, cursor };
  const last = { ...first, items: [viewer], nextCursor: null };
  assert.equal(validMemberScopePage(first, viewerQuery), true);
  assert.equal(validMemberScopePage(last, next), true);
  for (const nextCursor of [null, "", "A".repeat(513) + cursor]) {
    assert.equal(validMemberScopePage({ ...first, nextCursor }, viewerQuery), false);
  }
  assert.equal(validMemberScopePage({ ...first, items: [...rows].reverse() }, viewerQuery), false);
  assert.equal(validMemberScopePage({ ...first, counts: { admin: 1, viewer: 41 } }, next), false);
  assert.equal(validMemberScopePage({ ...last, items: [] }, next), false);
});

test("member scopes sends scope revision and preserves authorization errors after cancellation", async t => {
  const readMemberScopes = inventory.listMemberScopes!;
  let controller = new AbortController();
  let response = Response.json(page);
  let abort = false;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => {
    if (abort) controller.abort();
    return response;
  });
  const read = () => readMemberScopes(query, { scopeRevision: page.scopeRevision, signal: controller.signal });
  assert.deepEqual(await read(), { ok: true, data: page });
  const [url, options] = fetch.mock.calls[0]!.arguments;
  assert.ok(options);
  assert.equal(url, "/api/management" + memberScopesPath(query));
  assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), page.scopeRevision);
  assert.equal(options.signal, controller.signal);

  response = Response.json({ ...page, scopeRevision: "other" });
  assert.deepEqual(await read(), { ok: false, error: { status: 403, code: "forbidden" } });
  response = Response.json({ ...page, extra: true });
  assert.deepEqual(await read(), { ok: false, error: { status: 503, code: "unavailable" } });
  response = Response.json({ code: "cursor-expired" }, { status: 400 });
  assert.deepEqual(await read(), { ok: false, error: { status: 400, code: "cursor-expired" } });

  abort = true;
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    response = new Response(null, { status });
    assert.deepEqual(await read(), { ok: false, error: { status, code } });
  }
  for (const result of [Response.json(page), Response.json({}, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(read(), { name: "AbortError" });
  }
});
