import assert from "node:assert/strict";
import { test } from "node:test";
import type { BulkPreflightItem, GroupPreflightPage, GroupPreflightQuery } from "../src/components/management/contracts.ts";
import { validGroupPreflightPage } from "./groupPreflight.ts";
import { inventory } from "./inventory.ts";

const getGroupPreflight = inventory.getGroupPreflight!;
const query = { siteId: "서울 본사", groupId: "a".repeat(64), reason: null, device: null } satisfies GroupPreflightQuery;
const asOf = "2026-12-28T12:00:00.000Z";
const windows = {
  id: "A", generation: 1, os: "windows", status: "insufficient",
  preflight: {
    arch: "x64", space: "insufficient", requiredMiB: 100, receivedAt: "2026-12-28T11:57:00.000Z",
    install: "system", service: "stopped", tray: "unknown", session: "active",
  },
} satisfies BulkPreflightItem;
const evidence = { id: "a", generation: 2, os: "unknown", status: "never", preflight: null } satisfies BulkPreflightItem;
const clear = {
  ...windows, id: "b", status: "enough",
  preflight: { ...windows.preflight, space: "enough", service: "running", tray: "running" },
} satisfies BulkPreflightItem;
const counts = { space: 1, windows: 1, macos: 0, linux: 0, unknown: 1, evidence: 1, clear: 1 };
const page = {
  ...query, scopeRevision: "scope", asOf, total: 3, counts, items: [windows, evidence, clear],
} satisfies GroupPreflightPage;
const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };

test("group preflight scopes exact filters and retains pre-filter counts", async t => {
  const filtered = { ...query, reason: "windows" } as const;
  const device = { ...query, groupId: null, device: "a", reason: "windows" } as const;
  const devicePage = {
    ...page, ...device, total: 1, counts: { ...counts, space: 0, windows: 0, unknown: 0, clear: 0 }, items: [],
  };
  let body: GroupPreflightPage = { ...page, ...filtered, items: [windows] };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  assert.deepEqual(await getGroupPreflight(filtered, request), { ok: true, data: body });
  body = devicePage;
  assert.deepEqual(await getGroupPreflight(device, request), { ok: true, data: body });
  for (const [index, [url, options]] of fetch.mock.calls.map(call => call.arguments).entries()) {
    const params = new URLSearchParams({ site: query.siteId });
    if (index === 0) params.set("group", query.groupId);
    params.set("reason", "windows");
    if (index === 1) params.set("device", "a");
    assert.equal(url, "/api/management/group-preflight?" + params);
    assert.ok(options);
    assert.equal(options.signal, request.signal);
    assert.equal(new Headers(options.headers).get("X-Rete-Scope-Revision"), "scope");
    assert.equal(options.body, undefined);
  }
});

test("group preflight rejects invalid query values before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const invalid of [
    { siteId: " " }, { groupId: "A".repeat(64) }, { reason: "all" }, { reason: "" },
    { device: "" }, { device: 123 }, { device: "a&reason=clear" },
    { os: "" }, { os: "Windows" }, { os: "android" }, { os: null }, { os: ["windows", "linux"] },
  ]) {
    assert.deepEqual(await getGroupPreflight({ ...query, ...invalid } as GroupPreflightQuery, request), {
      ok: false, error: { status: 400, code: "invalid-query" },
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("group preflight enforces the exact shape, rows, ordering and reason counts", () => {
  assert.equal(validGroupPreflightPage(page, query), true);
  for (const invalid of [
    { ...page, extra: true }, { ...page, scopeRevision: "" }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, groupId: null }, { ...page, reason: "clear" }, { ...page, total: 4 },
    { ...page, counts: { ...counts, extra: 0 } }, { ...page, counts: { ...counts, evidence: undefined } },
    { ...page, counts: { ...counts, space: 0 } }, { ...page, counts: { ...counts, unknown: 2 } },
    { ...page, items: [evidence, windows, clear] }, { ...page, items: [windows, evidence, evidence] },
    { ...page, items: [{ ...windows, alias: "hidden" }, evidence, clear] },
    { ...page, items: [{ ...windows, preflight: { ...windows.preflight, receivedAt: "2026-12-28T11:56:59.999Z" } }, evidence, clear] },
  ]) {
    assert.equal(validGroupPreflightPage(invalid, query), false, JSON.stringify(invalid));
  }
  const onlyClear = { ...query, reason: "clear" } as const;
  assert.equal(validGroupPreflightPage({ ...page, ...onlyClear, items: [clear] }, onlyClear), true);
  assert.equal(validGroupPreflightPage({ ...page, ...onlyClear, items: [evidence] }, onlyClear), false);
  const exact = { ...query, device: "A" };
  assert.equal(validGroupPreflightPage({ ...page, ...exact }, exact), false);
  assert.equal(validGroupPreflightPage({
    ...page, ...exact, total: 1, counts: { ...counts, space: 0, windows: 0, unknown: 0, clear: 0 }, items: [evidence],
  }, exact), false);
});

test("group preflight requires 20 rows for 21 matches and feasible counts for unseen rows", () => {
  const items = Array.from({ length: 20 }, (_, index) => ({ ...evidence, id: String(index).padStart(2, "0") }));
  const capped = {
    ...page, total: 21, counts: { ...counts, space: 0, windows: 0, unknown: 0, evidence: 21, clear: 0 }, items,
  };
  assert.equal(validGroupPreflightPage(capped, query), true);
  assert.equal(validGroupPreflightPage({ ...capped, items: items.slice(1) }, query), false);
  assert.equal(validGroupPreflightPage({ ...capped, counts: { ...capped.counts, clear: 1 } }, query), false);
});

test("group preflight adapter requires the response to echo the requested OS", async t => {
  const scoped = { ...query, os: "windows", reason: "clear" } as const satisfies GroupPreflightQuery;
  const response = { ...page, ...scoped, total: 2, counts: { ...counts, evidence: 0 }, items: [clear] };
  const { os: _os, ...withoutOs } = response;
  let body: GroupPreflightPage = response;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

  assert.deepEqual(await getGroupPreflight(scoped, request), { ok: true, data: response });
  const input = fetch.mock.calls[0].arguments[0];
  assert.ok(typeof input === "string" || input instanceof URL);
  const url = new URL(input, "https://example.test");
  assert.equal(url.pathname, "/api/management/group-preflight");
  assert.deepEqual(url.searchParams.getAll("os"), ["windows"]);
  assert.equal(url.searchParams.get("reason"), "clear");
  assert.equal(url.searchParams.get("site"), query.siteId);
  assert.equal(url.searchParams.get("group"), query.groupId);

  for (body of [
    withoutOs,
    { ...response, os: "macos" as const },
    { ...response, items: [{ ...evidence, id: clear.id }], counts: { ...response.counts, evidence: 1, clear: 0 },
      reason: "evidence" as const },
  ]) {
    const filters = { ...scoped, reason: body.reason };
    assert.deepEqual(await getGroupPreflight(filters, request), unavailable);
  }
  body = response;
  assert.deepEqual(await getGroupPreflight({ ...query, reason: "clear" }, request), unavailable);
});

test("group preflight rejects other platform counts hidden by the page limit or reason", () => {
  const scoped = { ...query, os: "windows" } as const;
  const items = Array.from({ length: 20 }, (_, index) => ({ ...clear, id: String(index).padStart(2, "0") }));
  const capped = {
    ...page, ...scoped, total: 21, items,
    counts: { space: 0, windows: 1, macos: 0, linux: 0, unknown: 0, evidence: 0, clear: 20 },
  };
  assert.equal(validGroupPreflightPage(capped, scoped), true);
  for (const os of ["macos", "linux"] as const) {
    const hidden = { ...capped, counts: { ...capped.counts, windows: 0, [os]: 1 } };
    assert.equal(validGroupPreflightPage(hidden, scoped), false);

    const filtered = { ...scoped, reason: "clear" } as const;
    const filteredPage = { ...hidden, ...filtered, total: 2, items: [clear], counts: { ...hidden.counts, clear: 1 } };
    assert.equal(validGroupPreflightPage(filteredPage, filtered), false);
  }
});

test("group preflight keeps unknown OS distinct from the diagnostic unknown reason", () => {
  const scoped = { ...query, os: "unknown", reason: "evidence" } as const;
  const response = {
    ...page, ...scoped, total: 2, items: [{ ...evidence, id: "a" }, { ...evidence, id: "b" }],
    counts: { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 2, clear: 0 },
  };
  assert.equal(validGroupPreflightPage(response, scoped), true);
  assert.equal(validGroupPreflightPage({
    ...response, items: [evidence], counts: { ...response.counts, evidence: 1, clear: 1 },
  }, scoped), false);

  const diagnostic = { ...scoped, reason: "unknown" } as const;
  assert.equal(validGroupPreflightPage({ ...response, ...diagnostic, items: [] }, diagnostic), true);
});

test("group preflight preserves late authorization failures and cancels other late responses", async t => {
  let controller: AbortController | undefined;
  let response = Response.json({ ...page, scopeRevision: "another-scope" });
  t.mock.method(globalThis, "fetch", async () => {
    controller?.abort();
    return response;
  });
  assert.deepEqual(await getGroupPreflight(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getGroupPreflight(query, { ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
  for (const result of [Response.json(page), Response.json({}, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(getGroupPreflight(query, { ...request, signal: controller.signal }), { name: "AbortError" });
  }
});
