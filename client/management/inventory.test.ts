import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory, postLogout, readConsoleSession } from "./inventory.ts";
import type { ClientQuery, PolicyDraft } from "../src/components/management/contracts.ts";

const query: ClientQuery = {
  q: "서울 + &", site: "site & 1", group: "group/1", os: "macos",
  status: "delayed", sort: { by: "name", direction: "desc" },
  cursor: "opaque+/=", limit: 25,
};
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };
const notFound = { ok: false, error: { status: 404, code: "not-found" } };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };
const fetchOptions = {
  credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
} as const;

const groupId = "a".repeat(64);
const policyDraft = {
  module: "terminal", organization: "allow",
  group: { id: groupId, action: "approval_required" },
  device: { id: "pc1", action: "deny" },
  targets: [{ id: "pc1", editVersion: "b".repeat(64) }, { id: "pc2", editVersion: "c".repeat(64) }],
} as const satisfies PolicyDraft;

test("policy preview posts the scoped draft and validates every response row", async t => {
  const first = {
    id: "pc1", generation: 1, groupId, organization: "allow", group: "approval_required",
    device: "deny", proposed: "deny", conflict: true, local: "unknown", effective: "unknown",
  };
  const second = {
    ...first, id: "pc2", groupId: "d".repeat(64), group: null, device: null, proposed: "allow", conflict: false,
  };
  const preview = { scopeRevision: request.scopeRevision, module: policyDraft.module, items: [first, second] };
  let body: unknown = preview;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(body));
  assert.deepEqual(await inventory.previewPolicy!(policyDraft, request), { ok: true, data: preview });
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/management/policy-preview", {
    ...fetchOptions, method: "POST", referrerPolicy: "strict-origin", signal: request.signal,
    headers: {
      Accept: "application/json", "Content-Type": "application/json", "X-Rete-Scope-Revision": request.scopeRevision,
      "X-Rete-Policy-Observation": "1",
    },
    body: JSON.stringify(policyDraft),
  }]);
  const observation = { version: 2, receivedAt: "2026-12-27T00:00:00.000Z" };
  const observed = { ...first, local: "allow", effective: "approval_required", observation };
  body = { ...preview, items: [observed, second] };
  assert.deepEqual(await inventory.previewPolicy!(policyDraft, request), { ok: true, data: body });
  for (body of [
    null, { ...preview, scopeRevision: "old" }, { ...preview, module: "clipboard.text-image" },
    { ...preview, items: [second, first] }, { ...preview, items: [first, first] }, { ...preview, items: [first] },
    ...[
      { generation: 0 }, { generation: 1.5 }, { groupId: "invalid" }, { organization: "deny" },
      { group: null }, { device: null }, { proposed: "approval_required" }, { conflict: false },
      { local: "allow" }, { effective: "deny" }, { realPolicy: "deny" },
      { observation }, { local: "allow", effective: "deny" },
    ].map(change => ({ ...preview, items: [{ ...first, ...change }, second] })),
    ...[
      { local: "deny" }, { local: "unknown" }, { effective: "unknown" }, { effective: "approve" },
      ...[
        { version: 0 }, { version: -1 }, { version: 1.5 }, { version: Number.MAX_SAFE_INTEGER + 1 },
        { version: "2" }, { receivedAt: "2026-02-30T00:00:00Z" },
        { receivedAt: "2026-12-27T00:00:00+00:00" }, { extra: true },
      ].map(change => ({ observation: { ...observation, ...change } })),
      { observation: null },
    ].map(change => ({ ...preview, items: [{ ...observed, ...change }, second] })),
    { ...preview, items: [first, { ...second, group: "approval_required" }] },
    { ...preview, items: [{ ...first, groupId: null, group: null }, second] },
  ]) {
    assert.deepEqual(await inventory.previewPolicy!(policyDraft, request), unavailable);
  }
});

test("view-only policy preview posts the exact draft and validates reported observations", async t => {
  const draft = { ...policyDraft, module: "session.view-only" } as const;
  const first = {
    id: "pc1", generation: 1, groupId, organization: "allow", group: "approval_required",
    device: "deny", proposed: "deny", conflict: true, local: "unknown", effective: "unknown",
  };
  const second = {
    ...first, id: "pc2", groupId: "d".repeat(64), group: null, device: null, proposed: "allow", conflict: false,
  };
  const preview = { scopeRevision: request.scopeRevision, module: draft.module, items: [first, second] };
  let body: unknown = preview;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(body));
  // Exercise the new wire value before the draft type is widened.
  const run = () => inventory.previewPolicy!(draft as unknown as PolicyDraft, request);

  assert.deepEqual(await run(), { ok: true, data: preview });
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/management/policy-preview", {
    ...fetchOptions, method: "POST", referrerPolicy: "strict-origin", signal: request.signal,
    headers: {
      Accept: "application/json", "Content-Type": "application/json", "X-Rete-Scope-Revision": request.scopeRevision,
      "X-Rete-Policy-Observation": "1",
    },
    body: JSON.stringify(draft),
  }]);

  body = { ...preview, module: "terminal" };
  assert.deepEqual(await run(), unavailable, "rejects a mismatched response module");

  const observation = { version: 2, receivedAt: "2026-12-27T00:00:00.000Z" };
  const observed = { ...first, observation, local: "allow", effective: "approval_required" };
  const locallyDenied = { ...observed, local: "deny", effective: "deny" };
  for (const item of [observed, locallyDenied]) {
    body = { ...preview, items: [item, second] };
    assert.deepEqual(await run(), { ok: true, data: body });
  }

  const changes = {
    "wrong proposed decision": { proposed: "approval_required" },
    "wrong conflict flag": { conflict: false },
    "unexpected observation": { observation },
    "null observation": { observation: null },
    "reported local value": { local: "allow" },
    "reported effective value": { effective: "deny" },
  };
  for (const [label, change] of Object.entries(changes)) {
    body = { ...preview, items: [{ ...first, ...change }, second] };
    assert.deepEqual(await run(), unavailable, label);
  }

  const observationChanges = {
    "local deny relaxed to allow": { local: "deny", effective: "allow" },
    "local deny relaxed to approval": { local: "deny" },
    "unknown reported local decision": { local: "unknown" },
    "unknown reported effective decision": { effective: "unknown" },
    "invalid reported effective decision": { effective: "approve" },
    "null reported observation": { observation: null },
    "zero version": { observation: { ...observation, version: 0 } },
    "negative version": { observation: { ...observation, version: -1 } },
    "fractional version": { observation: { ...observation, version: 1.5 } },
    "unsafe version": { observation: { ...observation, version: Number.MAX_SAFE_INTEGER + 1 } },
    "string version": { observation: { ...observation, version: "2" } },
    "impossible receipt date": { observation: { ...observation, receivedAt: "2026-02-30T00:00:00Z" } },
    "noncanonical receipt time": { observation: { ...observation, receivedAt: "2026-12-27T00:00:00+00:00" } },
    "missing receipt time": { observation: { version: observation.version } },
    "extra observation key": { observation: { ...observation, extra: true } },
    "host lock field on reported row": { host_view_only: true },
  };
  for (const [label, change] of Object.entries(observationChanges)) {
    body = { ...preview, items: [{ ...observed, ...change }, second] };
    assert.deepEqual(await run(), unavailable, label);
  }
});

test("policy preview isolates draft errors and preserves authorization when aborted", async t => {
  let status = 400;
  let code = "invalid-preview";
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (status === 401 || status === 403) controller.abort();
    return Response.json({ code }, { status });
  });
  const run = () => inventory.previewPolicy!(policyDraft, { ...request, signal: controller.signal });
  assert.deepEqual(await run(), { ok: false, error: { status, code } });
  status = 409;
  code = "stale-preview";
  assert.deepEqual(await run(), { ok: false, error: { status, code } });
  code = "stale-assignment";
  assert.deepEqual(await run(), unavailable);
  status = 404;
  assert.deepEqual(await run(), notFound);
  status = 401;
  assert.deepEqual(await run(), { ok: false, error: { status, code: "unauthenticated" } });
  status = 403;
  controller = new AbortController();
  assert.deepEqual(await run(), forbidden);
});

const retiredQuery = { q: "PC", site: "서울 + &", cursor: null };
const retiredAt = "2026-12-27T02:00:00.000Z";
const retiredRow = {
  id: "pc_1", generation: 2, siteId: retiredQuery.site, retiredAt,
  events: [
    { kind: "retired", generation: 2, siteId: retiredQuery.site, recordedAt: retiredAt },
    { kind: "registered", generation: 1, siteId: "prior/site", recordedAt: retiredAt },
  ],
};
const retiredPage = {
  scopeRevision: request.scopeRevision, total: 1, items: [retiredRow], nextCursor: null,
};

test("retired reads encode filters, preserve scoped headers and omit unset parameters", async t => {
  const cursor = "opaque+/=?";
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, _init: RequestInit) =>
    Response.json(url.endsWith("/retired")
      ? { ...retiredPage, items: [], total: 0 }
      : { ...retiredPage, total: 21 }));
  const result = await inventory.listRetired!({ ...retiredQuery, cursor }, request);
  assert.deepEqual(result, { ok: true, data: { ...retiredPage, total: 21 } });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/retired?q=PC&site=%EC%84%9C%EC%9A%B8+%2B+%26&cursor=opaque%2B%2F%3D%3F");
  assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.equal(init.signal, request.signal);
  assert.equal((await inventory.listRetired!({ q: "", site: null, cursor: null }, request)).ok, true);
  assert.equal(fetch.mock.calls[1].arguments[0], "/api/management/retired");
});

test("retired follow-up pages match the final remainder or leave room for another page", async t => {
  const followUp = { ...retiredQuery, cursor: "opaque" };
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...retiredRow, id: `pc_${i}` }));
  let body: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  for (const [total, count, nextCursor, valid] of [
    [20, 1, null, false],
    [21, 2, null, false],
    [21, 20, null, false],
    [21, 20, "next", false],
    [40, 20, "next", false],
    [41, 19, "next", false],
    [21, 1, null, true],
    [40, 20, null, true],
    [41, 20, "next", true],
  ] as const) {
    body = { ...retiredPage, total, items: rows.slice(0, count), nextCursor };
    assert.deepEqual(await inventory.listRetired!(followUp, request),
      valid ? { ok: true, data: body } : unavailable, `${total}/${count} next=${nextCursor}`);
  }
});

test("retired reads reject malformed fields, rows, filters and history", async t => {
  let body: unknown = retiredPage;
  t.mock.method(globalThis, "fetch", async () => Response.json(body));
  assert.deepEqual(await inventory.listRetired!(retiredQuery, request), { ok: true, data: retiredPage });
  for (body of [
    null, { ...retiredPage, scopeRevision: undefined }, { ...retiredPage, total: -1 },
    { ...retiredPage, nextCursor: "x".repeat(513) },
    { ...retiredPage, items: [retiredRow, retiredRow], total: 2 },
    { ...retiredPage, items: Array.from({ length: 21 }, (_, i) => ({ ...retiredRow, id: `pc_${i}` })), total: 21 },
    ...[
      { id: "laptop" }, { id: "pc/x" }, { generation: 0 }, { siteId: "other" },
      { retiredAt: "2026-02-30T02:00:00.000Z" }, { alias: "private" }, { events: [] },
      { events: Array(21).fill(retiredRow.events[0]) },
      ...[
        { kind: "registered" }, { generation: 1 }, { siteId: "other" },
        { recordedAt: "2026-12-26T02:00:00.000Z" },
      ].map(change => ({ events: [{ ...retiredRow.events[0], ...change }] })),
      { events: [retiredRow.events[0], { ...retiredRow.events[1], generation: 3 }] },
    ].map(change => ({ ...retiredPage, items: [{ ...retiredRow, ...change }] })),
  ]) {
    assert.deepEqual(await inventory.listRetired!(retiredQuery, request), unavailable);
  }
  body = { ...retiredPage, scopeRevision: "stale", items: null };
  assert.deepEqual(await inventory.listRetired!(retiredQuery, request), forbidden);
});

test("retired reads preserve authorization and cursor-expired errors", async t => {
  let status = 400;
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (status !== 400) controller.abort();
    return Response.json({ code: "cursor-expired" }, { status });
  });
  assert.deepEqual(await inventory.listRetired!(retiredQuery, { ...request, signal: controller.signal }),
    { ok: false, error: { status: 400, code: "cursor-expired" } });
  for (const [failure, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = failure;
    controller = new AbortController();
    assert.deepEqual(await inventory.listRetired!(retiredQuery, { ...request, signal: controller.signal }),
      { ok: false, error: { status, code } });
  }
});

test("live reads use management URLs, encoded query parameters, and scoped headers", async t => {
  const session = { scopeRevision: request.scopeRevision };
  const device = { ...session, device: { id: "device_1-2" } };
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, _init: RequestInit) =>
    Response.json(url.endsWith("/device_1-2") ? device : session));

  assert.deepEqual(await inventory.getSession(request), { ok: true, data: session });
  assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: session });
  assert.deepEqual(await inventory.getDevice(device.device.id, request), { ok: true, data: device });
  await inventory.listClients({ ...query, site: null, group: null, os: null, status: null, cursor: null }, request);

  assert.deepEqual(fetch.mock.calls.map(call => call.arguments[0]), [
    "/api/management/me",
    "/api/management/clients?q=%EC%84%9C%EC%9A%B8+%2B+%26&sort=name&direction=desc&limit=25&site=site+%26+1&group=group%2F1&os=macos&status=delayed&cursor=opaque%2B%2F%3D",
    "/api/management/clients/device_1-2",
    "/api/management/clients?q=%EC%84%9C%EC%9A%B8+%2B+%26&sort=name&direction=desc&limit=25",
  ]);
  for (const [index, call] of fetch.mock.calls.entries()) {
    const [, init] = call.arguments;
    assert.ok(init, "Expected fetch request options");
    const { headers, ...options } = init;
    assert.deepEqual(options, { ...fetchOptions, signal: request.signal });
    assert.deepEqual(Object.fromEntries(new Headers(headers)), index === 0
      ? { accept: "application/json" }
      : { accept: "application/json", "x-rete-scope-revision": request.scopeRevision });
  }
});

test("live lists send versionState only when set and preserve version data", async t => {
  const page = {
    scopeRevision: request.scopeRevision,
    versionCounts: { below: 1, met: 0, unknown: 0, unconfigured: 0 },
    items: [{ id: "device-1", versionTarget: { target: "2.0.0", state: "below" } }],
  };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(page));
  assert.deepEqual(await inventory.listClients({ ...query, versionState: "below" }, request), {
    ok: true, data: page,
  });
  await inventory.listClients({ ...query, versionState: null }, request);
  await inventory.listClients(query, request);
  assert.deepEqual(fetch.mock.calls.map(call =>
    new URL(call.arguments[0], "https://console.localhost").searchParams.getAll("versionState")),
  [["below"], [], []]);
});

const reportModeQuery: ClientQuery = { ...query, status: null };
const acceptingRow = { id: "pc1" };
const suspendedRow = { id: "pc2", reportSuspended: true };
const reportModePage = {
  scopeRevision: request.scopeRevision,
  reportModeCounts: { accepting: 1, suspended: 1 },
  total: 2,
  items: [acceptingRow, suspendedRow],
};

test("live lists encode report mode and require support only when selected", async t => {
  let payload: unknown = reportModePage;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload));
  for (const reportMode of [undefined, null, "accepting", "suspended"] as const) {
    payload = reportMode == null ? reportModePage : {
      ...reportModePage, total: 1, items: [reportMode === "accepting" ? acceptingRow : suspendedRow],
    };
    assert.deepEqual(await inventory.listClients({ ...reportModeQuery, reportMode }, request),
      { ok: true, data: payload });
  }
  assert.deepEqual(fetch.mock.calls.map(call =>
    new URL(call.arguments[0], "https://console.localhost").searchParams.getAll("reportMode")),
  [[], [], ["accepting"], ["suspended"]]);

  payload = { scopeRevision: request.scopeRevision, total: 2, items: reportModePage.items };
  assert.deepEqual(await inventory.listClients(reportModeQuery, request), { ok: true, data: payload });
  assert.deepEqual(await inventory.listClients({ ...reportModeQuery, reportMode: "suspended" }, request), unavailable);
});

test("live lists reject malformed counts and contradictory report mode pages", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const reportModeCounts of [
    null, [], { accepting: 1 }, { accepting: 1, suspended: 1, extra: 0 },
    { accepting: "1", suspended: 1 }, { accepting: -1, suspended: 3 },
    { accepting: 0.5, suspended: 1.5 }, { accepting: Number.MAX_SAFE_INTEGER + 1, suspended: 0 },
    { accepting: Number.MAX_SAFE_INTEGER, suspended: 1 },
    { accepting: 2, suspended: 0 }, { accepting: 0, suspended: 2 },
  ]) {
    payload = { ...reportModePage, reportModeCounts };
    assert.deepEqual(await inventory.listClients(reportModeQuery, request), unavailable);
  }
  for (const changes of [
    { total: 3 }, { total: -1 }, { items: null }, { items: [null] },
    { items: [{ reportSuspended: false }] }, { items: [{ reportSuspended: null }] },
    { items: [acceptingRow, suspendedRow, { id: "pc3" }] },
  ]) {
    payload = { ...reportModePage, ...changes };
    assert.deepEqual(await inventory.listClients(reportModeQuery, request), unavailable);
  }
  payload = { ...reportModePage, total: 1, items: [acceptingRow] };
  assert.deepEqual(await inventory.listClients({ ...reportModeQuery, reportMode: "suspended" }, request), unavailable);
  payload = { ...reportModePage, total: 1, items: [suspendedRow] };
  assert.deepEqual(await inventory.listClients({ ...reportModeQuery, reportMode: "accepting" }, request), unavailable);
});

test("report mode totals allow reductions only after a downstream filter", async t => {
  const featureCounts = {
    available: 1, "not-included": 0, "policy-blocked": 0, "permission-required": 0,
    "not-applicable": 0, unknown: 0,
  };
  const page = {
    ...reportModePage,
    reportModeCounts: { accepting: 2, suspended: 2 },
    total: 1, items: [suspendedRow],
  };
  let payload: unknown = page;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  for (const reportMode of [null, "suspended"] as const) {
    const filters = { ...reportModeQuery, reportMode };
    payload = page;
    assert.deepEqual(await inventory.listClients(filters, request), unavailable);
    for (const later of [{ status: "delayed" }, { versionState: "below" }] as const) {
      assert.deepEqual(await inventory.listClients({ ...filters, ...later }, request), { ok: true, data: page });
      payload = { ...page, total: 5 };
      assert.deepEqual(await inventory.listClients({ ...filters, ...later }, request), unavailable);
      payload = page;
    }
    payload = {
      ...page, featureFilters: true, featureCounts,
      items: [{ ...suspendedRow, featureReport: { id: "terminal", status: "available" } }],
    };
    const feature = { ...filters, feature: "terminal" } as const;
    assert.deepEqual(await inventory.listClients(feature, request), unavailable);
    assert.deepEqual(await inventory.listClients({ ...feature, featureStatus: "available" }, request),
      { ok: true, data: payload });
  }
  payload = { ...page, total: 3 };
  assert.deepEqual(await inventory.listClients({ ...reportModeQuery, reportMode: "suspended", status: "delayed" },
    request), unavailable);
});

test("report mode validation preserves authorization failures", async t => {
  const selected = { ...reportModeQuery, reportMode: "suspended" } as const;
  let status = 200;
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (status !== 200) controller.abort();
    return Response.json({ scopeRevision: "stale", reportModeCounts: null }, { status });
  });
  assert.deepEqual(await inventory.listClients(selected, request), forbidden);
  for (const [failure, code] of [[401, "unauthenticated"], [403, "forbidden"]] as const) {
    status = failure;
    assert.deepEqual(await inventory.listClients(selected, { ...request, signal: controller.signal }),
      { ok: false, error: { status, code } });
  }
});

test("live lists send feature filters and omit null values", async t => {
  const page = {
    scopeRevision: request.scopeRevision,
    total: 1, featureFilters: true,
    featureCounts: {
      available: 0, "not-included": 0, "policy-blocked": 0,
      "permission-required": 0, "not-applicable": 0, unknown: 1,
    },
    items: [{ id: "pc1", featureReport: { id: "clipboard.text-image", status: "unknown" } }],
  };
  const selected = { ...query, feature: "clipboard.text-image", featureStatus: "unknown" } as const;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(page));
  for (const filters of [selected, { ...selected, featureStatus: null }, {
    ...selected, feature: null, featureStatus: null,
  }]) {
    assert.deepEqual(await inventory.listClients(filters, request), { ok: true, data: page });
  }
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => {
    const params = new URL(url, "https://console.localhost").searchParams;
    return [params.getAll("feature"), params.getAll("featureStatus")];
  }), [
    [["clipboard.text-image"], ["unknown"]],
    [["clipboard.text-image"], []],
    [[], []],
  ]);
});

test("feature-filtered lists reject invalid pages and preserve authorization failures", async t => {
  const counts = {
    available: 1, "not-included": 0, "policy-blocked": 0,
    "permission-required": 0, "not-applicable": 0, unknown: 0,
  };
  const page = {
    scopeRevision: request.scopeRevision, total: 1, featureFilters: true, featureCounts: counts,
    items: [{ featureReport: { id: "terminal", status: "available" } }],
  };
  const selected = { ...query, status: null, cursor: null, feature: "terminal", featureStatus: "available" } as const;
  let payload: unknown;
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload, { status }));
  for (const invalid of [
    ...[undefined, null, "1", -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map(total => ({ ...page, total })),
    { ...page, featureCounts: { ...counts, unknown: Number.MAX_SAFE_INTEGER } },
    { ...page, featureFilters: undefined }, { ...page, featureFilters: false },
    { ...page, featureCounts: undefined }, { ...page, featureCounts: { available: 1 } },
    { ...page, featureCounts: { ...counts, available: "1" } },
    { ...page, featureCounts: { ...counts, available: -1 } },
    { ...page, featureCounts: { ...counts, available: 0.5 } },
    { ...page, items: undefined }, { ...page, items: [null] }, { ...page, items: [{}] },
    { ...page, items: [{ featureReport: { id: "core.host", status: "available" } }] },
    { ...page, items: [{ featureReport: { id: "terminal", status: "policy-blocked" } }] },
  ]) {
    payload = invalid;
    assert.deepEqual(await inventory.listClients(selected, request), unavailable);
  }
  const featureOnly = { ...selected, featureStatus: null };
  for (const reportStatus of ["unsupported", "not-applicable"]) {
    payload = { ...page, items: [{ featureReport: { id: "terminal", status: reportStatus } }] };
    assert.deepEqual(await inventory.listClients(featureOnly, request), unavailable);
  }
  payload = { ...page, featureCounts: { ...counts, "not-applicable": 1 } };
  assert.deepEqual(await inventory.listClients(selected, request), unavailable);
  payload = { ...page, total: 2, items: [...page.items, ...page.items], featureCounts: { ...counts, unknown: 1 } };
  assert.deepEqual(await inventory.listClients(featureOnly, request), unavailable);
  payload = { ...page, total: 2 };
  assert.deepEqual(await inventory.listClients(featureOnly, request), unavailable);
  payload = { ...page, total: 2, featureCounts: { ...counts, unknown: 1 } };
  assert.deepEqual(await inventory.listClients(selected, request), unavailable);
  payload = { ...page, featureCounts: { ...counts, unknown: 1 } };
  assert.deepEqual(await inventory.listClients(featureOnly, request), unavailable);
  assert.deepEqual(await inventory.listClients(selected, request), { ok: true, data: payload });
  payload = { ...page, featureCounts: { ...counts, available: 3, unknown: 2 } };
  for (const filters of [selected, featureOnly]) {
    assert.deepEqual(await inventory.listClients(filters, request), unavailable);
    for (const later of [{ status: "delayed" }, { versionState: "below" }] as const) {
      assert.deepEqual(await inventory.listClients({ ...filters, ...later }, request), { ok: true, data: payload });
    }
  }
  payload = { ...page, total: 0 };
  assert.deepEqual(await inventory.listClients({ ...selected, status: "delayed" }, request), unavailable);
  payload = {
    ...page, featureCounts: { ...counts, available: 0, "not-applicable": 1 },
    items: [{ featureReport: { id: "core.host", status: "not-applicable" } }],
  };
  const host = { ...featureOnly, feature: "core.host" } as const;
  assert.deepEqual(await inventory.listClients(host, request), { ok: true, data: payload });
  payload = { ...page, total: 2, scopeRevision: "stale" };
  assert.deepEqual(await inventory.listClients(selected, request), forbidden);
  payload = { ...page, total: 2, code: "no-membership" };
  for (const [failure, code] of [[401, "unauthenticated"], [403, "no-membership"]] as const) {
    status = failure;
    assert.deepEqual(await inventory.listClients(selected, request), { ok: false, error: { status, code } });
  }
});

test("aborted version-filtered lists discard the received page", async t => {
  const controller = new AbortController();
  const response = new Response();
  t.mock.method(response, "json", async () => {
    controller.abort();
    return { scopeRevision: request.scopeRevision, versionCounts: { below: 1 } };
  });
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => response);
  await assert.rejects(inventory.listClients(
    { ...query, versionState: "below" },
    { ...request, signal: controller.signal },
  ), { name: "AbortError" });
  assert.equal(fetch.mock.calls[0]?.arguments[1].signal, controller.signal);
});

for (const status of [401, 403, 200, 500]) {
  test(`GET body abort after HTTP ${status} headers preserves authorization failures only`, async t => {
    const controller = new AbortController();
    const response = new Response(null, { status });
    t.mock.method(response, "json", async () => {
      controller.abort();
      throw controller.signal.reason;
    });
    t.mock.method(globalThis, "fetch", async () => response);
    const result = inventory.getSession({ signal: controller.signal });
    if (status === 401) {
      assert.deepEqual(await result, { ok: false, error: { status, code: "unauthenticated" } });
    } else if (status === 403) {
      assert.deepEqual(await result, forbidden);
    } else {
      await assert.rejects(result, { name: "AbortError" });
    }
  });
}

test("GET preserves no-membership when abort races with a readable 403 body", async t => {
  const controller = new AbortController();
  const response = new Response(null, { status: 403 });
  t.mock.method(response, "json", async () => {
    controller.abort();
    return { code: "no-membership" };
  });
  t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await inventory.getSession({ signal: controller.signal }), {
    ok: false, error: { status: 403, code: "no-membership" },
  });
});

test("live reads normalize HTTP, malformed JSON, and network errors while preserving abort", async t => {
  let response: Response;
  const fetch = t.mock.method(globalThis, "fetch", async () => response);
  for (const [status, serverCode, expectedCode] of [
    [400, "cursor-expired", "cursor-expired"],
    [400, "internal-details", "invalid-query"],
    [401, "internal-details", "unauthenticated"],
    [403, "no-membership", "no-membership"],
    [403, "internal-details", "forbidden"],
    [404, "internal-details", "not-found"],
  ] as const) {
    response = Response.json({ code: serverCode, secret: "discarded" }, { status });
    assert.deepEqual(await inventory.listClients(query, request), {
      ok: false, error: { status, code: expectedCode },
    });
  }

  response = new Response("invalid JSON", { status: 401 });
  assert.deepEqual(await inventory.getSession({}), {
    ok: false, error: { status: 401, code: "unauthenticated" },
  });
  response = new Response("invalid JSON");
  assert.deepEqual(await inventory.getSession({}), unavailable);
  response = Response.json({ code: "internal-details" }, { status: 500 });
  assert.deepEqual(await inventory.getSession({}), unavailable);
  fetch.mock.mockImplementation(async () => { throw new TypeError("network error"); });
  assert.deepEqual(await inventory.getSession({}), unavailable);
  await assert.rejects(inventory.getSession({ signal: AbortSignal.abort() }), { name: "AbortError" });
});

test("live scope and device guards reject stale or mismatched data and skip invalid IDs", async t => {
  let payload: unknown = {
    scopeRevision: "stale", device: { id: "device-1" }, versionCounts: { below: 1 },
  };
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  assert.deepEqual(await inventory.listClients({ ...query, versionState: "below" }, request), forbidden);
  assert.deepEqual(await inventory.getDevice("device-1", request), forbidden);
  payload = { device: { id: "device-1" } };
  assert.deepEqual(await inventory.listClients(query, request), forbidden);
  payload = { scopeRevision: request.scopeRevision, device: { id: "device-2" } };
  assert.deepEqual(await inventory.getDevice("device-1", request), notFound);

  const callsBeforeInvalidIds = fetch.mock.callCount();
  for (const id of ["", "../me", "a/b", "a%2Fb", "a?b", "a".repeat(65)]) {
    assert.deepEqual(await inventory.getDevice(id, request), notFound);
  }
  assert.equal(fetch.mock.callCount(), callsBeforeInvalidIds);
});

const operationId = "a1234567-1234-4234-8234-123456789abc";

test("assignment POST sends an operation header only when provided", async t => {
  const body = { targets: [{ id: "pc1", editVersion: "v1" }], changes: { group: "서울" } };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json({ updated: 1 }));
  for (const id of [undefined, operationId]) {
    assert.deepEqual(await inventory.assign!(body, request.scopeRevision, id), { updated: 1 });
    const [url, init] = fetch.mock.calls.at(-1)!.arguments;
    assert.equal(url, "/api/management/assignments");
    assert.deepEqual(init, {
      ...fetchOptions, method: "POST", referrerPolicy: "strict-origin",
      headers: {
        "Content-Type": "application/json", "X-Rete-Scope-Revision": request.scopeRevision,
        ...(id === undefined ? {} : { "X-Rete-Operation-Id": id }),
      },
      body: JSON.stringify(body),
    });
  }
});

function receiptFixture() {
  return {
    operationId, completedAt: "2026-12-27T00:00:00.000Z", updated: 1,
    snapshotHash: "13d07a4a7db8b1e4862e195787ed3bda4293ab54d60903f571bab06a3b4b81fc",
    targets: [
      { id: "pc2", generation: 2, outcome: "unchanged" },
      { id: "pc1", generation: 1, outcome: "updated" },
    ],
  };
}

test("receipt history forwards filters and preserves authorization after abort", async t => {
  const { targets, ...receipt } = receiptFixture();
  const summary = { ...receipt, targetCount: targets.length };
  const page = { scopeRevision: request.scopeRevision, total: 1, items: [summary], nextCursor: null };
  const query = { device: "pc_1", operationId, cursor: null };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(page));
  assert.deepEqual(await inventory.listReceipts!(query, request), { ok: true, data: page });
  const [url, { headers, ...options }] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, "/api/management/assignment-receipts?device=pc_1&operationId=" + operationId);
  assert.equal(new Headers(headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.deepEqual(options, { ...fetchOptions, signal: request.signal });

  for (const [status, expected] of [
    [401, { ok: false, error: { status: 401, code: "unauthenticated" } }],
    [403, forbidden],
  ] as const) {
    const controller = new AbortController();
    fetch.mock.mockImplementationOnce(async () => {
      controller.abort();
      return new Response("invalid JSON", { status });
    });
    assert.deepEqual(await inventory.listReceipts!(query, { ...request, signal: controller.signal }), expected);
  }
  fetch.mock.mockImplementationOnce(async () => Response.json({ code: "cursor-expired" }, { status: 400 }));
  assert.deepEqual(await inventory.listReceipts!({ device: "", operationId: "", cursor: "opaque+/=" }, request),
    { ok: false, error: { status: 400, code: "cursor-expired" } });
  assert.equal(fetch.mock.calls.at(-1)!.arguments[0], "/api/management/assignment-receipts?cursor=opaque%2B%2F%3D");
});

test("receipt history rejects contradictions and accepts a 20+1 result", async t => {
  const { targets, ...receipt } = receiptFixture();
  const rows = Array.from({ length: 21 }, (_, index) => ({
    ...receipt, operationId: operationId.slice(0, -2) + index.toString(16).padStart(2, "0"),
    targetCount: targets.length,
  }));
  const page = { scopeRevision: request.scopeRevision, total: 21, items: rows.slice(0, 20), nextCursor: "page2" };
  const last = { ...page, items: rows.slice(20), nextCursor: null };
  const firstQuery = { device: "", operationId: "", cursor: null };
  const secondQuery = { ...firstQuery, cursor: "page2" };
  let body: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(body));
  assert.deepEqual(await inventory.listReceipts!(firstQuery, request), { ok: true, data: page });
  assert.equal(fetch.mock.calls[0]!.arguments[0], "/api/management/assignment-receipts");
  body = last;
  assert.deepEqual(await inventory.listReceipts!(secondQuery, request), { ok: true, data: last });

  for (const invalid of [
    null, { ...page, scopeRevision: "stale" }, { ...page, extra: true }, { ...page, total: 21.5 },
    { ...page, total: 20 }, { ...page, nextCursor: null }, { ...page, nextCursor: "x".repeat(513) },
    { ...page, items: rows }, { ...page, items: page.items.toReversed() },
    ...[
      { operationId: "invalid" }, { operationId: rows[1]!.operationId },
      { completedAt: "2026-02-30T00:00:00.000Z" }, { completedAt: "2026-12-26T00:00:00.000Z" },
      { targetCount: 101 }, { targetCount: 0 }, { updated: 3 }, { updated: 0.5 },
      { snapshotHash: "A".repeat(64) }, { actor_hash: "private" },
    ].map(patch => ({ ...page, items: [{ ...rows[0], ...patch }, ...page.items.slice(1)] })),
  ]) {
    body = invalid;
    assert.deepEqual(await inventory.listReceipts!(firstQuery, request), unavailable);
  }
  for (const invalid of [{ ...last, items: [] }, { ...last, items: rows.slice(19) }, { ...page, nextCursor: "page3" }]) {
    body = invalid;
    assert.deepEqual(await inventory.listReceipts!(secondQuery, request), unavailable);
  }
  body = { ...last, total: 1 };
  assert.deepEqual(await inventory.listReceipts!({ ...firstQuery, operationId }, request), unavailable);
});

test("receipt GET forwards scope and validates the raw receipt", async t => {
  const receipt = receiptFixture();
  let payload: unknown = receipt;
  let status = 200;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(payload, { status }));
  assert.deepEqual(await inventory.getReceipt!(operationId, request), { ok: true, data: receipt });
  const [url, { headers, ...options }] = fetch.mock.calls[0]!.arguments;
  assert.equal(url, "/api/management/assignment-receipts/" + operationId);
  assert.deepEqual(options, { ...fetchOptions, signal: request.signal });
  assert.deepEqual(Object.fromEntries(new Headers(headers)), {
    accept: "application/json", "x-rete-scope-revision": request.scopeRevision,
  });
  for (const malformed of [
    null, { ...receipt, operationId: operationId.toUpperCase() }, { ...receipt, completedAt: "" },
    { ...receipt, targets: [] }, { ...receipt, targets: [receipt.targets[0], receipt.targets[0]] },
    { ...receipt, targets: [{ id: "../pc1", generation: 1, outcome: "updated" }] },
    { ...receipt, targets: [{ id: "pc1", generation: 0, outcome: "updated" }] },
    { ...receipt, targets: [{ id: "pc1", generation: 1, outcome: "unknown" }] },
    { ...receipt, updated: 2 },
    { ...receipt, snapshotHash: undefined },
    { ...receipt, snapshotHash: receipt.snapshotHash.toUpperCase() },
    { ...receipt, snapshotHash: receipt.snapshotHash + "\n" },
    { ...receipt, snapshotHash: "0".repeat(64) },
    { ...receipt, targets: receipt.targets.toReversed() },
    { ...receipt, targets: receipt.targets.map(target => ({ ...target, generation: target.generation + 1 })) },
  ]) {
    payload = malformed;
    assert.deepEqual(await inventory.getReceipt!(operationId, request), unavailable);
  }
  for (const [failure, expected] of [
    [401, { ok: false, error: { status: 401, code: "unauthenticated" } }],
    [403, forbidden], [404, notFound], [503, unavailable],
  ] as const) {
    status = failure;
    assert.deepEqual(await inventory.getReceipt!(operationId, request), expected);
  }
  const calls = fetch.mock.callCount();
  assert.deepEqual(await inventory.getReceipt!("../clients", request), notFound);
  assert.equal(fetch.mock.callCount(), calls);
});

test("receipt digest failure is unavailable", async t => {
  t.mock.method(globalThis, "fetch", async () => Response.json(receiptFixture()));
  const digest = t.mock.method(globalThis.crypto.subtle, "digest", async () => {
    throw new Error("digest failed");
  });
  assert.deepEqual(await inventory.getReceipt!(operationId, request), unavailable);
  assert.equal(digest.mock.callCount(), 1);
});

test("receipt abort during digest preserves the abort reason", async t => {
  const controller = new AbortController();
  const reason = new Error("receipt check cancelled");
  const subtle = globalThis.crypto.subtle;
  const digest = subtle.digest.bind(subtle);
  t.mock.method(globalThis, "fetch", async () => Response.json(receiptFixture()));
  t.mock.method(subtle, "digest", async (algorithm: AlgorithmIdentifier, bytes: BufferSource) => {
    const hash = await digest(algorithm, bytes);
    controller.abort(reason);
    return hash;
  });
  await assert.rejects(inventory.getReceipt!(operationId, { ...request, signal: controller.signal }),
    error => error === reason);
});

test("receipt discards a generation change during digest", async t => {
  const receipt = receiptFixture();
  const response = new Response();
  const subtle = globalThis.crypto.subtle;
  const digest = subtle.digest.bind(subtle);
  t.mock.method(response, "json", async () => receipt);
  t.mock.method(globalThis, "fetch", async () => response);
  t.mock.method(subtle, "digest", async (algorithm: AlgorithmIdentifier, bytes: BufferSource) => {
    const hash = await digest(algorithm, bytes);
    receipt.targets[0]!.generation++;
    return hash;
  });
  assert.deepEqual(await inventory.getReceipt!(operationId, request), unavailable);
});

const remainingHeader = "X-Rete-Session-Remaining-Ms";

test("console session reads the login revision and deadline from the same unscoped GET", async t => {
  const session = { scopeRevision: request.scopeRevision };
  const revision = "a".repeat(32);
  const headers = new Headers({ "X-Rete-Session-Revision": revision, [remainingHeader]: "1800000" });
  t.mock.getter(globalThis, "performance", () => ({ now: () => 100 }));
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(session, { headers }));

  assert.deepEqual(await readConsoleSession(request.signal), {
    result: { ok: true, data: session }, revision, deadline: 1_800_100,
  });
  assert.equal(fetch.mock.callCount(), 1);
  assert.deepEqual(fetch.mock.calls[0]?.arguments, ["/api/management/me", {
    ...fetchOptions, headers: new Headers({ Accept: "application/json" }), signal: request.signal,
  }]);

  headers.append("X-Rete-Session-Revision", revision);
  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
  headers.set("X-Rete-Session-Revision", revision.toUpperCase());
  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
  headers.delete("X-Rete-Session-Revision");
  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
  assert.deepEqual(await inventory.getSession({}), { ok: true, data: session });
});

test("console session fails closed for missing, malformed or duplicate remaining time", async t => {
  const session = { scopeRevision: request.scopeRevision };
  const headers = new Headers({ "X-Rete-Session-Revision": "a".repeat(32) });
  t.mock.method(globalThis, "fetch", async () => Response.json(session, { headers }));

  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
  for (const value of ["", "0", "-1", "+1", "01", "1.0", "1e3", "1800001", "1 0"]) {
    headers.set(remainingHeader, value);
    assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null }, value);
  }
  headers.set(remainingHeader, "1000");
  headers.append(remainingHeader, "1000");
  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
  assert.deepEqual(await inventory.getSession({}), { ok: true, data: session });
});

test("console session uses each request start when response bodies complete out of order", async t => {
  let now = 100;
  t.mock.getter(globalThis, "performance", () => ({ now: () => now }));
  const session = { scopeRevision: request.scopeRevision };
  const revision = "a".repeat(32);
  const slow = Response.json(session, { headers: { "X-Rete-Session-Revision": revision, [remainingHeader]: "100" } });
  let completeBody!: (data: typeof session) => void;
  const body = new Promise<typeof session>(resolve => { completeBody = resolve; });
  t.mock.method(slow, "json", () => body);
  const fetch = t.mock.method(globalThis, "fetch", async () => slow);
  const first = readConsoleSession();

  now = 199;
  fetch.mock.mockImplementation(async () => Response.json(session, {
    headers: { "X-Rete-Session-Revision": revision, [remainingHeader]: "2" },
  }));
  assert.deepEqual(await readConsoleSession(), {
    result: { ok: true, data: session }, revision, deadline: 201,
  });

  now = 200;
  completeBody(session);
  assert.deepEqual(await first, { result: unavailable, revision: null });
});

test("console session preserves authorization errors and cancellation", async t => {
  const headers = { "X-Rete-Session-Revision": "a".repeat(32) };
  const controller = new AbortController();
  const response = Response.json({ code: "no-membership" }, { status: 403, headers });
  t.mock.method(response, "json", async () => {
    controller.abort();
    return { code: "no-membership" };
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => response);
  assert.deepEqual(await readConsoleSession(controller.signal), {
    result: { ok: false, error: { status: 403, code: "no-membership" } }, revision: null,
  });
  fetch.mock.mockImplementation(async () => new Response("malformed JSON", { headers }));
  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
  await assert.rejects(readConsoleSession(controller.signal), { name: "AbortError" });
  fetch.mock.mockImplementation(async () => { throw new TypeError("network error"); });
  assert.deepEqual(await readConsoleSession(), { result: unavailable, revision: null });
});

test("logout only sends a revision header for a valid explicit revision", async t => {
  const revision = "a".repeat(32);
  let status = 204;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    new Response(null, { status }));

  for (const invalid of [undefined, "", revision.toUpperCase(), revision + ", " + revision]) {
    assert.equal(await postLogout(invalid), false);
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(await postLogout(revision), true);
  assert.deepEqual(fetch.mock.calls[0]?.arguments, ["/auth/logout", {
    ...fetchOptions, method: "POST", referrerPolicy: "strict-origin",
    headers: new Headers({ "X-Rete-Session-Revision": revision }),
  }]);
  status = 409;
  assert.equal(await postLogout(revision), false);
});

test("logout uses a same-origin POST and only confirms HTTP 204", async t => {
  let status = 204;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    new Response(null, { status }));

  assert.equal(await postLogout(), true);
  for (const rejectedStatus of [200, 302, 403]) {
    status = rejectedStatus;
    assert.equal(await postLogout(), false);
  }
  assert.equal(fetch.mock.callCount(), 4);
  for (const call of fetch.mock.calls) {
    assert.deepEqual(call.arguments, ["/auth/logout", {
      ...fetchOptions, method: "POST", referrerPolicy: "strict-origin",
    }]);
  }
  fetch.mock.mockImplementation(async () => { throw new TypeError("network error"); });
  await assert.rejects(postLogout(), { name: "TypeError", message: "network error" });
});

const siteReview = {
  siteId: "서울/+?🏢", cause: "report-delay", affected: 2, revision: "a".repeat(64),
  acknowledgedBy: null, acknowledgedAt: null, owner: null, claimedAt: null,
};

test("site review GET and POST use canonical scoped URLs and validate success", async t => {
  let payload: unknown = siteReview;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) =>
    Response.json(payload));
  const body = { action: "acknowledge", revision: siteReview.revision } as const;

  assert.deepEqual(await inventory.getSiteReview!(siteReview.siteId, request), { ok: true, data: siteReview });
  payload = {
    ...siteReview, revision: "b".repeat(64), acknowledgedBy: "member1", acknowledgedAt: "2026-12-27T00:00:00Z",
  };
  assert.deepEqual(await inventory.reviewSite!(siteReview.siteId, body, request), { ok: true, data: payload });
  for (const [index, { arguments: [url, init] }] of fetch.mock.calls.entries()) {
    assert.equal(url, "/api/management/site-reviews/7ISc7Jq4Lys_8J-Pog");
    const { headers, ...options } = init;
    assert.deepEqual(Object.fromEntries(new Headers(headers)), {
      accept: "application/json", "x-rete-scope-revision": request.scopeRevision,
      "x-rete-review-history": "1",
      ...(index === 1 ? { "content-type": "application/json" } : {}),
    });
    assert.deepEqual(options, {
      ...fetchOptions, signal: request.signal,
      ...(index === 1 ? { method: "POST", referrerPolicy: "strict-origin", body: JSON.stringify(body) } : {}),
    });
  }

  for (const invalid of [null, { ...siteReview, siteId: "other" }, { ...siteReview, affected: 0 },
    { ...siteReview, owner: "member1" }, { ...siteReview, revision: "A".repeat(64) }]) {
    payload = invalid;
    assert.deepEqual(await inventory.getSiteReview!(siteReview.siteId, request), unavailable);
  }
  const calls = fetch.mock.callCount();
  for (const id of ["", "\ud800"]) assert.deepEqual(await inventory.getSiteReview!(id, request), notFound);
  assert.equal(fetch.mock.callCount(), calls);
});

test("site review failures settle from headers and POST is never retried", async t => {
  let status = 401;
  let cancelled = 0;
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(
    new ReadableStream({ cancel() { cancelled++; } }), { status },
  ));
  const body = { action: "claim", revision: siteReview.revision } as const;
  const failures = [
    [401, { ok: false, error: { status: 401, code: "unauthenticated" } }],
    [403, forbidden], [404, notFound],
    [409, { ok: false, error: { status: 409, code: "stale-review" } }],
    [503, unavailable],
  ] as const;
  for (const [failure, expected] of failures) {
    status = failure;
    assert.deepEqual(await inventory.reviewSite!(siteReview.siteId, body, request), expected);
    assert.deepEqual(await inventory.getSiteReview!(siteReview.siteId, request), expected);
  }
  assert.equal(cancelled, failures.length * 2);
  fetch.mock.mockImplementation(async () => { throw new TypeError("connection lost"); });
  assert.deepEqual(await inventory.reviewSite!(siteReview.siteId, body, request), unavailable);
  assert.equal(fetch.mock.callCount(), failures.length * 2 + 1);
});

test("site review discards success when the request is aborted during body receipt", async t => {
  const controller = new AbortController();
  const response = new Response();
  t.mock.method(response, "json", async () => {
    controller.abort();
    return siteReview;
  });
  t.mock.method(globalThis, "fetch", async () => response);
  await assert.rejects(inventory.getSiteReview!(siteReview.siteId, {
    ...request, signal: controller.signal,
  }), { name: "AbortError" });
});

const reportControl = {
  id: "pc_1", generation: 2, suspended: true, revision: "b".repeat(64),
  events: [{ action: "suspend", actor: "m1", recordedAt: retiredAt }],
};

test("report control posts only the transition and validates the returned target and state", async t => {
  let body: unknown = reportControl;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(body));
  const action = { action: "suspend", revision: "a".repeat(64) } as const;
  const run = () => inventory.controlReport!("pc_1", action, request);
  assert.deepEqual(await run(), { ok: true, data: reportControl });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "/api/management/report-controls/pc_1");
  assert.equal(init.method, "POST");
  assert.equal(init.signal, request.signal);
  assert.equal(new Headers(init.headers).get("X-Rete-Scope-Revision"), request.scopeRevision);
  assert.deepEqual(JSON.parse(init.body as string), action);
  for (body of [
    { ...reportControl, id: "other" }, { ...reportControl, suspended: false },
    { ...reportControl, generation: 0 }, { ...reportControl, revision: "A".repeat(64) },
    { ...reportControl, events: Array(21).fill(reportControl.events[0]) },
    { ...reportControl, events: [{ ...reportControl.events[0], actor: "other/member" }] },
    { ...reportControl, events: [{ ...reportControl.events[0], recordedAt: "2026-02-30T02:00:00Z" }] },
  ]) {
    const calls = fetch.mock.callCount();
    assert.deepEqual(await run(), unavailable);
    assert.equal(fetch.mock.callCount(), calls + 1);
  }
});

test("report control preserves late authorization failures and never retries", async t => {
  let status = 409;
  let controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (status === 401 || status === 403) controller.abort();
    if (status === 503) throw new TypeError("connection lost");
    return new Response(null, { status });
  });
  const run = () => inventory.controlReport!("pc_1", { action: "resume", revision: "a".repeat(64) },
    { ...request, signal: controller.signal });
  assert.deepEqual(await run(), { ok: false, error: { status: 409, code: "stale-control" } });
  status = 503;
  assert.deepEqual(await run(), unavailable);
  status = 401;
  assert.deepEqual(await run(), { ok: false, error: { status: 401, code: "unauthenticated" } });
  controller = new AbortController();
  status = 403;
  assert.deepEqual(await run(), forbidden);
  assert.equal(fetch.mock.callCount(), 4);
});

test("detail accepts legacy and just-moved report controls and rejects conflicting detail evidence", async t => {
  const device = { id: "pc_1", enrollment: { generation: 2 }, reportSuspended: true,
    reportControl: { ...reportControl, events: [] } };
  let detail: unknown = device;
  t.mock.method(globalThis, "fetch", async () => Response.json({ scopeRevision: request.scopeRevision, device: detail }));
  const run = () => inventory.getDevice("pc_1", request);
  assert.equal((await run()).ok, true);
  detail = { id: "pc_1" };
  assert.equal((await run()).ok, true);
  for (detail of [
    { ...device, reportControl: null },
    { ...device, reportControl: { ...reportControl, id: "other" } },
    { ...device, enrollment: { generation: 3 } },
    { ...device, reportSuspended: undefined },
    { ...device, reportControl: { ...reportControl, suspended: false } },
  ]) {
    assert.deepEqual(await run(), unavailable);
  }
});
