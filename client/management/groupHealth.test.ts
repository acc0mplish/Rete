import assert from "node:assert/strict";
import { test } from "node:test";
import type { GroupHealth } from "../src/components/management/contracts.ts";
import { inventory } from "./inventory.ts";

const getGroupHealth = inventory.getGroupHealth!;
const query = { siteId: "site-a", groupId: "a".repeat(64) };
const siteQuery = { ...query, groupId: null };
const page = {
  ...query, scopeRevision: "scope", asOf: "2026-12-28T12:00:00.000Z", total: 8, unassigned: 0,
  reports: { suspended: 1, outage: 1, pending: 1, never: 1, delayed: 1, longUnreported: 1, normal: 2 },
  versions: { below: 1, met: 1, unknown: 0, unconfigured: 0 },
} satisfies GroupHealth;
const request = { scopeRevision: page.scopeRevision, signal: new AbortController().signal };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

const emptySite = {
  ...page, ...siteQuery, total: 0,
  reports: { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: 0 },
  versions: { below: 0, met: 0, unknown: 0, unconfigured: 0 },
};

test("group health reads site and group scopes with the revision and signal", async t => {
  let body: GroupHealth = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _options: RequestInit) => Response.json(body));
  assert.deepEqual(await getGroupHealth(query, request), { ok: true, data: page });
  body = emptySite;
  assert.deepEqual(await getGroupHealth(siteQuery, request), { ok: true, data: emptySite });
  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    "/api/management/group-health?site=site-a&group=" + query.groupId,
    "/api/management/group-health?site=site-a",
  ]);
  for (const call of fetch.mock.calls) {
    assert.deepEqual(call.arguments[1], {
      credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
      signal: request.signal, headers: new Headers({ Accept: "application/json", "X-Rete-Scope-Revision": "scope" }),
    });
  }
});

test("group health rejects invalid query IDs before fetch", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(page));
  for (const invalid of [
    { ...query, siteId: "" }, { ...query, siteId: "a&group=b" }, { ...query, siteId: "a".repeat(65) },
    { ...query, groupId: "" }, { ...query, groupId: "A".repeat(64) }, { ...query, groupId: "a".repeat(63) },
  ]) {
    assert.deepEqual(await getGroupHealth(invalid, request), { ok: false, error: { status: 400, code: "invalid-query" } });
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("group health validates feature and original report state counts together", async t => {
  const terminal = {
    available: 2, "not-included": 1, "policy-blocked": 1, "permission-required": 1,
    "not-applicable": 0, unknown: 3,
  };
  const featureCounts = {
    terminal, "clipboard.text-image": terminal,
    "core.host": { ...terminal, unknown: 2, "not-applicable": 1 },
  };
  const reportStates = { normal: 3, delayed: 1, "long-unreported": 1, "never-reported": 1, pending: 2 };
  const extended = { ...page, featureCounts, reportStates } satisfies GroupHealth;
  let body: unknown = extended;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await getGroupHealth(query, request), { ok: true, data: extended });

  const zeroFeatures = {
    available: 0, "not-included": 0, "policy-blocked": 0, "permission-required": 0,
    "not-applicable": 0, unknown: 0,
  };
  body = {
    ...emptySite,
    featureCounts: { terminal: zeroFeatures, "clipboard.text-image": zeroFeatures, "core.host": zeroFeatures },
    reportStates: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 },
  } satisfies GroupHealth;
  assert.deepEqual(await getGroupHealth(siteQuery, request), { ok: true, data: body });

  for (const invalid of [
    { ...page, featureCounts },
    { ...page, reportStates },
    { ...extended, extra: 0 },
    { ...extended, featureCounts: { ...featureCounts, microphone: terminal } },
    { ...extended, featureCounts: { ...featureCounts, "core.host": undefined } },
    { ...extended, featureCounts: { ...featureCounts, terminal: { ...terminal, extra: 0 } } },
    { ...extended, featureCounts: { ...featureCounts, terminal: { ...terminal, unknown: undefined } } },
    { ...extended, featureCounts: { ...featureCounts, terminal: { ...terminal, unknown: 2 } } },
    { ...extended, featureCounts: { ...featureCounts, terminal: { ...terminal, unknown: 2, "not-applicable": 1 } } },
    { ...extended, reportStates: { ...reportStates, pending: 1 } },
    { ...extended, reportStates: { ...reportStates, suspended: 0 } },
    { ...extended, reportStates: { ...reportStates, "never-reported": undefined, never: 1 } },
    ...[-1, 0.5, "3", Number.MAX_SAFE_INTEGER + 1].flatMap(count => [
      { ...extended, featureCounts: { ...featureCounts, terminal: { ...terminal, unknown: count } } },
      { ...extended, reportStates: { ...reportStates, normal: count } },
    ]),
  ]) {
    body = invalid;
    assert.deepEqual(await getGroupHealth(query, request), unavailable, JSON.stringify(invalid));
  }
});

test("group health rejects malformed fields, counts, times and response scopes", async t => {
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const invalid of [
    null, { ...page, deviceId: "private" }, { ...page, scopeRevision: "" },
    { ...page, asOf: "2026-12-28T12:00:00Z" }, { ...page, asOf: "2026-02-30T12:00:00.000Z" },
    { ...page, siteId: "site-b" }, { ...page, groupId: "b".repeat(64) }, { ...page, groupId: null },
    { ...page, total: 9 }, { ...page, unassigned: 1 }, { ...emptySite, ...query },
    { ...page, reports: { ...page.reports, pending: undefined } },
    { ...page, reports: { ...page.reports, pending: -1 } },
    { ...page, reports: { ...page.reports, pending: 0.5 } },
    { ...page, reports: { ...page.reports, pending: "1" } },
    { ...page, reports: { ...page.reports, pending: Number.MAX_SAFE_INTEGER + 1 } },
    { ...page, total: Number.MAX_SAFE_INTEGER, reports: { ...page.reports, suspended: Number.MAX_SAFE_INTEGER } },
    { ...page, versions: { ...page.versions, unknown: 1 } },
    { ...page, versions: { ...page.versions, extra: 0 } },
  ]) {
    body = invalid;
    assert.deepEqual(await getGroupHealth(query, request), unavailable, JSON.stringify(invalid));
  }
  body = { ...page, ...siteQuery, unassigned: 9 };
  assert.deepEqual(await getGroupHealth(siteQuery, request), unavailable);
  body = { ...page, scopeRevision: "another-scope" };
  assert.deepEqual(await getGroupHealth(query, request), { ok: false, error: { status: 403, code: "forbidden" } });
});

test("group health preserves late auth errors and cancels late success and 404", async t => {
  let controller: AbortController;
  let response: Response;
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return response;
  });
  for (const [status, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    controller = new AbortController();
    let canceled = false;
    response = new Response(new ReadableStream({ cancel() { canceled = true; } }), { status });
    assert.deepEqual(await getGroupHealth(query, { ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
    assert.equal(canceled, true);
  }
  for (const result of [Response.json(page), Response.json({ code: "not-found" }, { status: 404 })]) {
    controller = new AbortController();
    response = result;
    await assert.rejects(getGroupHealth(query, { ...request, signal: controller.signal }), { name: "AbortError" });
  }
});
