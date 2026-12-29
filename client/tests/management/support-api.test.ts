import assert from "node:assert/strict";
import { test } from "node:test";
import { createSupportApi, SupportAccessError, type SupportPreviewRow } from "../../management/supportApi.ts";

const scope = "test-scope";
const login = "a".repeat(32);
const active: SupportPreviewRow = {
  id: "fixture-relay", siteId: "west", transport: "relay", state: "active", canStop: true,
  revision: "12345678-1234-1234-1234-123456789abc",
};
const pending = {
  ...active, canStop: false, state: "pending", reason: "awaiting-host",
  cleanup: { input: "pending", transfer: "pending", grant: "pending" },
};

test("support API sends scoped same-origin requests and validates stop against exact target", async t => {
  const { signal } = new AbortController();
  const responses = [active, pending, { ...pending, revision: "22345678-1234-1234-1234-123456789abc" }];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    const read = responses.length === 3;
    assert.equal(url, "/api/management/support-" + (read ? "list" : "stop"));
    assert.equal(options.signal, signal);
    assert.equal(options.credentials, "same-origin");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.equal(options.method, "POST");
    const headers = new Headers(options.headers);
    assert.equal(headers.get("X-Rete-Scope-Revision"), scope);
    assert.equal(headers.get("X-Rete-Session-Revision"), login);
    assert.equal(headers.has("Authorization"), false);
    assert.deepEqual(JSON.parse(String(options.body)), read ? {} : { id: active.id, revision: active.revision });
    return Response.json({ scopeRevision: scope, items: [responses.shift()] });
  });
  const api = createSupportApi(scope, login);
  assert.deepEqual(await api.list(signal), [active]);
  assert.deepEqual(await api.stop(active, signal), [pending]);
  await assert.rejects(api.stop(active, signal), { message: "invalid-support-preview" });
});

test("rejects wrong scope, duplicate rows, false termination, denial and aborted replies", async t => {
  const responses = [
    Response.json({ scopeRevision: "other", items: [active] }),
    Response.json({ scopeRevision: scope, items: [active, active] }),
    Response.json({ scopeRevision: scope, items: [{ ...pending, state: "terminated", reason: "confirmed" }] }),
    Response.json({ code: "forbidden" }, { status: 403 }),
  ];
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    const response = responses.shift();
    if (response) return response;
    controller.abort();
    return Response.json({ scopeRevision: scope, items: [active] });
  });
  const api = createSupportApi(scope, login);
  for (let i = 0; i < 3; i++) {
    await assert.rejects(api.list(controller.signal), { message: "invalid-support-preview" });
  }
  await assert.rejects(api.list(controller.signal), SupportAccessError);
  await assert.rejects(api.list(controller.signal), { name: "AbortError" });
});
