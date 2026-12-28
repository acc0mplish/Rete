import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const request = { scopeRevision: "scope" };
const body = {
  targets: ["pc1", "pc2", "pc3", "pc4"].map(id => ({ id, editVersion: "a".repeat(64) })),
};
const asOf = "2026-12-27T00:03:00.000Z";
const common = { arch: "arm64", requiredMiB: 1, receivedAt: "2026-12-27T00:00:00.000Z" };
const windows = {
  id: "pc1", generation: 1, os: "windows", status: "insufficient",
  preflight: { ...common, space: "insufficient", install: "user", service: "not-applicable",
    tray: "running", session: "active" },
};
const macos = {
  id: "pc2", generation: 1, os: "macos", status: "enough",
  preflight: { ...common, receivedAt: asOf, space: "enough", screen: "denied", input: "granted" },
};
const linux = {
  id: "pc3", generation: 2, os: "linux", status: "unknown",
  preflight: { ...common, space: "unknown", session: "wayland", capture: "approval-required", input: "unknown" },
};
const never = { id: "pc4", generation: 1, os: "unknown", status: "never", preflight: null };
const page = { ...request, asOf, items: [windows, macos, linux, never] };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("bulk preflight posts scoped targets and validates the entire response", async t => {
  let payload: unknown = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(payload));
  assert.deepEqual(await inventory.previewPreflight!(body, request), { ok: true, data: page });
  assert.deepEqual(fetch.mock.calls[0].arguments, ["/api/management/preflight-preview", {
    credentials: "same-origin", cache: "no-store", redirect: "error", mode: "same-origin",
    method: "POST", referrerPolicy: "strict-origin", signal: undefined,
    headers: { Accept: "application/json", "Content-Type": "application/json", "X-Rete-Scope-Revision": "scope" },
    body: JSON.stringify(body),
  }]);
  for (const [status, os] of [["suspended", "unknown"], ["outage", "unknown"], ["stale", "linux"], ["missing", "macos"]]) {
    payload = { ...page, items: [windows, macos, linux, { ...never, os, status }] };
    assert.deepEqual(await inventory.previewPreflight!(body, request), { ok: true, data: payload });
  }
  for (payload of [
    null, { ...page, extra: true }, { ...page, scopeRevision: "other" },
    { ...page, asOf: "2026-02-30T00:00:00.000Z" }, { ...page, asOf: asOf.replace(".000", "") },
    { ...page, items: [macos, windows, linux, never] }, { ...page, items: [windows, windows, linux, never] },
    { ...page, items: [windows, macos, linux] },
    ...[
      { generation: 0 }, { generation: 1.5 }, { status: "enough" }, { status: "outage" },
      { os: "unknown" }, { os: "macos" }, { preflight: null }, { extra: true },
      ...[
        { requiredMiB: 0 }, { requiredMiB: 1048577 }, { service: "running" }, { tray: "denied" },
        { receivedAt: "2026-12-26T23:59:59.999Z" }, { receivedAt: "2026-12-27T00:03:00.001Z" },
        { receivedAt: "2026-12-27T00:00:00+00:00" }, { extra: true },
      ].map(change => ({ preflight: { ...windows.preflight, ...change } })),
    ].map(change => ({ ...page, items: [{ ...windows, ...change }, macos, linux, never] })),
    { ...page, items: [windows, { ...macos, preflight: { ...macos.preflight, input: "available" } }, linux, never] },
    ...[{ session: "x11" }, { session: "headless", capture: "available" }].map(change => ({
      ...page, items: [windows, macos, { ...linux, preflight: { ...linux.preflight, ...change } }, never],
    })),
    { ...page, items: [windows, macos, linux, { ...never, os: "windows" }] },
  ]) {
    assert.deepEqual(await inventory.previewPreflight!(body, request), unavailable);
  }

  const calls = fetch.mock.callCount();
  for (const targets of [[], [body.targets[0], body.targets[0]], [{ id: "pc1", editVersion: "bad" }]]) {
    assert.deepEqual(await inventory.previewPreflight!({ targets }, request), {
      ok: false, error: { status: 400, code: "invalid-preflight-preview" },
    });
  }
  assert.equal(fetch.mock.callCount(), calls);
});

test("bulk preflight accepts 120 ordered targets and validates the last target in both directions", async t => {
  const targets = Array.from({ length: 121 }, (_, index) => ({
    id: `pc${index}`, editVersion: "a".repeat(64),
  }));
  const preview = { targets: targets.slice(0, 120) };
  const items = preview.targets.map(({ id }) => ({ ...never, id }));
  let payload = { ...page, items };
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, _init: RequestInit) => Response.json(payload));

  assert.deepEqual(await inventory.previewPreflight!(preview, request), { ok: true, data: payload });
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1].body, JSON.stringify(preview));

  payload = { ...payload, items: [...items.slice(0, -1), { ...items[119], generation: 0 }] };
  assert.deepEqual(await inventory.previewPreflight!(preview, request), unavailable);
  payload = { ...payload, items: [...items.slice(0, -1), { ...items[119], id: targets[120].id }] };
  assert.deepEqual(await inventory.previewPreflight!(preview, request), unavailable);

  const calls = fetch.mock.callCount();
  for (const invalid of [targets, [...targets.slice(0, 119), { ...targets[119], editVersion: "bad" }],
    [...targets.slice(0, 119), targets[0]]]) {
    assert.deepEqual(await inventory.previewPreflight!({ targets: invalid }, request), {
      ok: false, error: { status: 400, code: "invalid-preflight-preview" },
    });
  }
  assert.equal(fetch.mock.callCount(), calls);
});

test("starting a batch watch retains its 100-target request limit", async t => {
  const targets = Array.from({ length: 101 }, (_, index) => ({
    id: `pc${index}`, editVersion: "a".repeat(64),
  }));
  const operationId = "12345678-abcd-4abc-8abc-123456789abc";
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 401 }));

  assert.deepEqual(await inventory.startWatchBatch!({ operationId, targets: targets.slice(0, 100) }, request), {
    ok: false, error: { status: 401, code: "unauthenticated" },
  });
  assert.deepEqual(await inventory.startWatchBatch!({ operationId, targets }, request), {
    ok: false, error: { status: 400, code: "invalid-watch-batch" },
  });
  assert.equal(fetch.mock.callCount(), 1);
});

test("bulk preflight preserves late authorization failures and maps only known request errors", async t => {
  let status = 400;
  let code = "invalid-preflight-preview";
  let controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    if (status === 401 || status === 403) {
      controller.abort();
      return new Response("malformed", { status });
    }
    return Response.json({ code }, { status });
  });
  for ([status, code] of [
    [400, "invalid-preflight-preview"], [409, "stale-preflight-preview"], [404, "not-found"],
    [401, "unauthenticated"], [403, "forbidden"],
  ] as const) {
    controller = new AbortController();
    assert.deepEqual(await inventory.previewPreflight!(body, { ...request, signal: controller.signal }), {
      ok: false, error: { status, code },
    });
  }
  for (status of [400, 404, 409, 502]) {
    code = "unexpected";
    assert.deepEqual(await inventory.previewPreflight!(body, request), unavailable);
  }
});
