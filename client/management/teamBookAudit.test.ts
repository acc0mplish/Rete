import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamBookAuditItem, TeamBookAuditPage, TeamBookAuditQuery } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";
import { teamBookAuditPath, validTeamBookAuditPage } from "./teamBookAudit.ts";

const query: TeamBookAuditQuery = { device: "Device_1", team: "team-1", action: null, cursor: null };
const share: TeamBookAuditItem = {
  action: "share", recordedAt: "2026-01-01T01:00:00.000Z", expiresAt: "2026-01-01T02:00:00.000Z",
  id: "Device_1", teamId: "team-1", siteId: "합성 사업장", generation: 2,
  grantId: "00000000-0000-4000-8000-000000000001", actor: "self",
};
const revoke: TeamBookAuditItem = { ...share, action: "revoke", recordedAt: "2026-01-01T01:30:00.000Z", actor: "admin" };
const page: TeamBookAuditPage = {
  scopeRevision: "synthetic-scope", device: query.device, team: query.team, action: null,
  items: [revoke, share], total: 2, nextCursor: null,
};
const cursor = "cGFnZQ.c2ln";
const generationQuery = { ...query, generation: share.generation };
const generationPage = { ...page, generation: share.generation };
const previousGenerationShare = {
  ...share, generation: 1, grantId: "00000000-0000-4000-8000-000000000002",
};

test("team book audit serializes only the exact query", () => {
  assert.equal(teamBookAuditPath({ device: null, team: null, action: null, cursor: null }), "/team-book-audit");
  assert.equal(teamBookAuditPath({ ...query, action: "revoke", cursor }),
    "/team-book-audit?device=Device_1&team=team-1&action=revoke&cursor=" + cursor);
  for (const invalid of [
    { ...query, extra: "synthetic" }, { ...query, device: "" }, { ...query, team: "x&action=share" },
    { ...query, action: "read" }, { ...query, cursor: "" }, { ...query, team: undefined },
  ]) assert.equal(teamBookAuditPath(invalid as TeamBookAuditQuery), null);
});

test("team book audit rejects invalid rows and mismatched filters", () => {
  assert.ok(validTeamBookAuditPage(page, query));
  assert.ok(validTeamBookAuditPage({ ...page, action: "revoke", items: [revoke], total: 1 },
    { ...query, action: "revoke" }));
  for (const row of [
    { ...share, actorHash: "synthetic" }, { ...share, actor: "viewer" }, { ...share, action: "read" },
    { ...share, id: "other" }, { ...share, teamId: "other" }, { ...share, siteId: " " },
    { ...share, generation: 0 }, { ...share, grantId: "00000000-0000-1000-8000-000000000001" },
    { ...share, recordedAt: "2026-01-01T01:00:00Z" }, { ...share, expiresAt: revoke.recordedAt },
    { ...revoke, recordedAt: revoke.expiresAt },
  ]) assert.equal(validTeamBookAuditPage({ ...page, items: [row], total: 1 }, query), false);
  for (const invalid of [
    { ...page, organizationId: "synthetic" }, { ...page, scopeRevision: " " }, { ...page, team: null },
    { ...page, action: "share" }, { ...page, items: [share, revoke] }, { ...page, items: [share, share] },
    { ...page, items: [revoke, { ...share, generation: 1 }] },
  ]) assert.equal(validTeamBookAuditPage(invalid, query), false);
});

test("team book audit serializes generation without changing existing parameter order", () => {
  const path = teamBookAuditPath({ ...generationQuery, action: "revoke", cursor });
  assert.ok(path);
  assert.ok(path.startsWith("/team-book-audit?"));
  const params = new URLSearchParams(path.slice("/team-book-audit?".length));
  assert.deepEqual(params.getAll("generation"), ["2"]);
  params.delete("generation");
  assert.equal(params.toString(), "device=Device_1&team=team-1&action=revoke&cursor=" + cursor);

  assert.equal(teamBookAuditPath({ ...generationQuery, device: null }), null);
  assert.equal(teamBookAuditPath({ ...generationQuery, extra: true } as TeamBookAuditQuery), null);
});

test("team book audit accepts only positive safe integer generations", () => {
  for (const generation of [1, Number.MAX_SAFE_INTEGER]) {
    const selected = { ...query, generation };
    const path = teamBookAuditPath(selected);
    assert.ok(path);
    assert.deepEqual(new URLSearchParams(path.split("?")[1]).getAll("generation"), [String(generation)]);
    assert.ok(validTeamBookAuditPage({ ...page, generation, items: [{ ...share, generation }], total: 1 }, selected));
  }

  for (const generation of [undefined, null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "2"]) {
    const invalid = { ...query, generation } as TeamBookAuditQuery;
    assert.equal(teamBookAuditPath(invalid), null);
    assert.equal(validTeamBookAuditPage({ ...generationPage, generation }, generationQuery), false);
  }
});

test("team book audit requires an exact generation echo and matching rows", () => {
  assert.ok(validTeamBookAuditPage(generationPage, generationQuery));
  const empty = { ...generationPage, items: [], total: 0 };
  assert.ok(validTeamBookAuditPage(empty, generationQuery));
  assert.equal(validTeamBookAuditPage({ ...page, items: [], total: 0 }, generationQuery), false);
  assert.equal(validTeamBookAuditPage(page, generationQuery), false);
  assert.equal(validTeamBookAuditPage(generationPage, query), false);
  assert.equal(validTeamBookAuditPage({ ...generationPage, generation: 1 }, generationQuery), false);
  assert.equal(validTeamBookAuditPage({ ...generationPage, extra: true }, generationQuery), false);

  const mixed = { ...page, items: [share, previousGenerationShare] };
  assert.ok(validTeamBookAuditPage(mixed, query));
  assert.equal(validTeamBookAuditPage({ ...mixed, generation: 2 }, generationQuery), false);
  assert.ok(validTeamBookAuditPage({ ...page, generation: 1, items: [previousGenerationShare], total: 1 },
    { ...query, generation: 1 }));
});

const site = "  합성 사업장 +&  ";

test("team book audit preserves site text across all site and generation combinations", () => {
  const basePath = "/team-book-audit?device=Device_1&team=team-1";
  const siteParameter = "&site=++%ED%95%A9%EC%84%B1+%EC%82%AC%EC%97%85%EC%9E%A5+%2B%26++";
  const sitePage = { ...page, site, items: [{ ...revoke, siteId: site }, { ...share, siteId: site }] };

  for (const [selected, response, expectedPath] of [
    [query, page, basePath],
    [generationQuery, generationPage, basePath + "&generation=2"],
    [{ ...query, site }, sitePage, basePath + siteParameter],
    [{ ...generationQuery, site }, { ...sitePage, generation: 2 }, basePath + "&generation=2" + siteParameter],
  ] as const) {
    assert.equal(teamBookAuditPath(selected), expectedPath);
    assert.ok(validTeamBookAuditPage(response, selected));
  }

  const path = teamBookAuditPath({ device: null, team: null, action: null, cursor: null, site });
  assert.equal(path, "/team-book-audit?" + siteParameter.slice(1));
});

test("team book audit rejects invalid site query values and extra keys", () => {
  for (const selected of [query, generationQuery]) {
    for (const invalid of [undefined, null, "", " \t\n", 1]) {
      assert.equal(teamBookAuditPath({ ...selected, site: invalid } as TeamBookAuditQuery), null);
    }
    assert.equal(teamBookAuditPath({ ...selected, site, extra: true } as TeamBookAuditQuery), null);
  }
});

test("team book audit requires an exact site echo and matching rows", () => {
  const empty = { ...page, items: [], total: 0 };
  const otherSiteShare = { ...previousGenerationShare, generation: share.generation };
  const siteShare = { ...share, siteId: site };
  const mixed = { ...page, items: [siteShare, otherSiteShare] };
  assert.ok(validTeamBookAuditPage(mixed, query));

  for (const [selected, response] of [[query, empty], [generationQuery, { ...empty, generation: 2 }]] as const) {
    const siteQuery = { ...selected, site };
    assert.ok(validTeamBookAuditPage({ ...response, site }, siteQuery));
    assert.equal(validTeamBookAuditPage(response, siteQuery), false);
    assert.equal(validTeamBookAuditPage({ ...response, site }, selected), false);
    assert.equal(validTeamBookAuditPage({ ...response, site, extra: true }, siteQuery), false);
    for (const invalid of [undefined, null, "", site.trim(), otherSiteShare.siteId, 1]) {
      assert.equal(validTeamBookAuditPage({ ...response, site: invalid }, siteQuery), false);
    }
    assert.equal(validTeamBookAuditPage({ ...response, site, items: mixed.items, total: 2 }, siteQuery), false);
  }
});

test("team book audit checks 20+1 pagination and opaque cursor shape", () => {
  const items = Array.from({ length: 20 }, (_, index) => ({
    ...share, grantId: "00000000-0000-4000-8000-" + String(index).padStart(12, "0"),
  }));
  const first = { ...page, items, total: 21, nextCursor: cursor };
  const later = { ...page, items: [share], total: 21 };
  assert.ok(validTeamBookAuditPage(first, query));
  assert.ok(validTeamBookAuditPage(later, { ...query, cursor }));
  for (const invalid of [
    { ...first, nextCursor: null }, { ...first, nextCursor: "a.b.c" },
    { ...first, nextCursor: "a.".padEnd(513, "b") }, { ...first, total: 20 },
    { ...first, total: Number.MAX_SAFE_INTEGER + 1 }, { ...first, items: items.slice(1) },
  ]) assert.equal(validTeamBookAuditPage(invalid, query), false);
  assert.equal(validTeamBookAuditPage({ ...first, total: 41 }, { ...query, cursor }), false);
  assert.equal(validTeamBookAuditPage({ ...later, items: [], total: 20 }, { ...query, cursor }), false);
});

const grantQuery = { ...generationQuery, site: share.siteId, grant: share.grantId };
const grantPage = { ...generationPage, site: grantQuery.site, grant: grantQuery.grant };

test("grant audit requires all bindings and serializes one grant without action or cursor", () => {
  const path = teamBookAuditPath(grantQuery);
  assert.ok(path);
  assert.ok(path.startsWith("/team-book-audit?"));
  assert.deepEqual([...new URLSearchParams(path.split("?")[1])].sort(), [
    ["device", share.id], ["generation", String(share.generation)], ["grant", share.grantId],
    ["site", share.siteId], ["team", share.teamId],
  ]);

  for (const key of ["device", "team", "generation", "site"] as const) {
    const missing = { ...grantQuery };
    Reflect.deleteProperty(missing, key);
    assert.equal(teamBookAuditPath(missing), null, key);
  }
  for (const patch of [
    { grant: undefined }, { grant: null }, { grant: "" }, { grant: "not-an-operation-id" },
    { grant: share.grantId + "&action=share" }, { device: null }, { team: null },
    { generation: 0 }, { site: " " }, { action: "share" }, { action: "revoke" }, { cursor },
  ]) {
    assert.equal(teamBookAuditPath({ ...grantQuery, ...patch } as TeamBookAuditQuery), null);
  }
});

test("grant audit requires an exact echo and isolates ordinary pages", () => {
  const ordinaryQuery = { ...generationQuery, site: grantQuery.site };
  for (const items of [[], [share], [revoke, share]]) {
    const ordinary = { ...generationPage, site: ordinaryQuery.site, items, total: items.length };
    const selectedPage = { ...ordinary, grant: grantQuery.grant };
    assert.ok(validTeamBookAuditPage(selectedPage, grantQuery));
    assert.ok(validTeamBookAuditPage(ordinary, ordinaryQuery));
    assert.equal(validTeamBookAuditPage(ordinary, grantQuery), false);
    assert.equal(validTeamBookAuditPage(selectedPage, ordinaryQuery), false);
    assert.equal(validTeamBookAuditPage({ ...ordinary, grant: undefined }, ordinaryQuery), false);
    for (const echo of [undefined, null, previousGenerationShare.grantId]) {
      assert.equal(validTeamBookAuditPage({ ...selectedPage, grant: echo }, grantQuery), false);
    }
  }
});

test("grant audit rejects invalid pair shape, chronology, and row bindings", () => {
  for (const items of [
    [revoke], [share, revoke], [revoke, revoke], [share, share], [revoke, share, share],
    [{ ...revoke, recordedAt: "2026-01-01T00:59:59.000Z", expiresAt: "2026-01-01T01:59:59.000Z" }, share],
    [{ ...revoke, expiresAt: "2026-01-01T02:01:00.000Z" }, share],
    ...[
      { id: "other-device" }, { teamId: "other-team" }, { siteId: "other-site" },
      { generation: 1 }, { grantId: previousGenerationShare.grantId },
    ].map(binding => [{ ...revoke, ...binding }, share]),
  ]) {
    assert.equal(validTeamBookAuditPage({ ...grantPage, items, total: items.length }, grantQuery), false);
  }
  assert.equal(validTeamBookAuditPage({ ...grantPage, nextCursor: cursor }, grantQuery), false);
});

test("team book audit uses scoped GET and maps failures", async t => {
  const signal = new AbortController().signal;
  const request = { scopeRevision: page.scopeRevision, signal };
  let response = Response.json(page);
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "/api/management/team-book-audit?device=Device_1&team=team-1");
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.signal, signal);
    assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), page.scopeRevision);
    return response;
  });
  const list = inventory.listTeamBookAudit!;
  assert.deepEqual(await list({ ...query, cursor: "malformed" }, request),
    { ok: false, error: { status: 400, code: "cursor-expired" } });
  assert.deepEqual(await list(query, { ...request, scopeRevision: "" }),
    { ok: false, error: { status: 403, code: "forbidden" } });
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await list(query, request), { ok: true, data: page });
  response = Response.json({ ...page, scopeRevision: "other" });
  assert.deepEqual(await list(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
  response = Response.json({ ...page, total: 0 });
  assert.deepEqual(await list(query, request), { ok: false, error: { status: 503, code: "unavailable" } });
  response = Response.json({ code: "cursor-expired" }, { status: 400 });
  assert.deepEqual(await list(query, request), { ok: false, error: { status: 400, code: "cursor-expired" } });
});

test("team book audit drops canceled data but forwards received 401 and 403", async t => {
  const list = inventory.listTeamBookAudit!;
  let controller = new AbortController();
  let response = Response.json(page);
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  const request = () => ({ scopeRevision: page.scopeRevision, signal: controller.signal });
  await assert.rejects(list(query, request()), { name: "AbortError" });
  await assert.rejects(list(query, request()), { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);

  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    response = new Response(new ReadableStream(), { status });
    await assert.doesNotReject(async () => {
      assert.deepEqual(await list(query, request()), { ok: false, error: { status, code } });
    });
    assert.equal(controller.signal.aborted, true);
  }
});
