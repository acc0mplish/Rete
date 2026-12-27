import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory, postLogout } from "./inventory.ts";
import type { ClientQuery } from "../src/components/management/contracts.ts";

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
