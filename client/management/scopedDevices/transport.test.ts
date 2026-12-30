import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { DeviceCommand } from "./model.ts";
import { createDeviceTransport } from "./transport.ts";

const origin = "https://127.0.0.1:18443";
const url = origin + "/synthetic/organization/devices";
const json = { "Content-Type": "application/json" };

function browser(t: TestContext, fetch: typeof window.fetch) {
  const context = { location: { origin }, origin, isSecureContext: true, fetch, top: {} };
  context.top = context;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { value: context, configurable: true });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
    else Reflect.deleteProperty(globalThis, "window");
  });
  return context;
}

function reply(body: BodyInit | null, status = 200, headers: HeadersInit = json, finalUrl = url) {
  const response = new Response(body, { status, headers });
  Object.defineProperty(response, "url", { value: finalUrl });
  return response;
}

function hasStatus(status: number) {
  return (error: unknown) => {
    assert.deepEqual(error, { status });
    return true;
  };
}

test("posts only fixed device commands and returns the unwrapped JSON body", async t => {
  const signal = new AbortController().signal;
  const commands: DeviceCommand[] = [
    { action: "list", query: "a?b#c" }, { action: "detail", id: "device-1" }, { action: "export" },
  ];
  const calls: Array<[unknown, RequestInit | undefined]> = [];
  browser(t, async (input, options) => {
    calls.push([input, options]);
    return reply('{"rows":[]}');
  });
  const transport = createDeviceTransport();
  for (const command of commands) {
    assert.deepEqual(await transport.request(command, signal), { rows: [] });
  }
  assert.deepEqual(calls, commands.map(command => [url, {
    method: "POST", credentials: "same-origin", mode: "cors", redirect: "error", cache: "no-store",
    signal, body: JSON.stringify(command),
    headers: { Accept: "application/json", ...json, "X-Rete-Device-Action": "review" },
  }]));
});

test("rejects unsafe browser origins, frames, and insecure contexts before fetch", async t => {
  assert.throws(createDeviceTransport, hasStatus(0));
  const fetch = t.mock.fn<typeof window.fetch>(async () => reply("{}"));
  const context = browser(t, fetch);
  const transport = createDeviceTransport();
  for (const unsafe of ["http://127.0.0.1:18443", "https://localhost:18443",
    "https://127.0.0.2:18443", "https://127.0.0.1.evil.invalid:18443", "https://127.0.0.1:65536"]) {
    context.location.origin = unsafe;
    context.origin = unsafe;
    assert.throws(createDeviceTransport, hasStatus(0));
  }
  context.location.origin = origin;
  context.origin = "null";
  assert.throws(createDeviceTransport, hasStatus(0));
  context.origin = origin;
  context.isSecureContext = false;
  assert.throws(createDeviceTransport, hasStatus(0));
  context.isSecureContext = true;
  context.top = {};
  assert.throws(createDeviceTransport, hasStatus(0));
  context.top = context;
  context.origin = context.location.origin = "https://127.0.0.1:18444";
  await assert.rejects(transport.request({ action: "export" }, new AbortController().signal), hasStatus(0));
  assert.equal(fetch.mock.callCount(), 0);
});

test("rejects malformed commands without reading getters or fetching", async t => {
  const fetch = t.mock.fn<typeof window.fetch>(async () => reply("{}"));
  browser(t, fetch);
  const transport = createDeviceTransport();
  const signal = new AbortController().signal;
  for (const input of [
    { action: "list" }, { action: "list", query: 1 }, { action: "list", query: "a".repeat(201) },
    { action: "detail", id: "../device" }, { action: "detail", id: "device", query: "" },
    { action: "export", id: "device" }, { action: "other" }, { action: "export", [Symbol()]: true },
    { action: "list", get query() { assert.fail("getter ran"); } },
  ]) {
    await assert.rejects(transport.request(input as DeviceCommand, signal), hasStatus(400));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("preserves only HTTP status for unsuccessful responses", async t => {
  let status = 400;
  browser(t, async () => reply(status === 204 ? null : '{"error":"synthetic"}', status));
  const transport = createDeviceTransport();
  for (status of [201, 204, 400, 401, 403, 404, 409, 500]) {
    await assert.rejects(transport.request({ action: "export" }, new AbortController().signal), hasStatus(status));
  }
});

test("rejects redirects, fetch errors, and invalid or oversized response bodies", async t => {
  const redirected = reply("{}");
  Object.defineProperty(redirected, "redirected", { value: true });
  const responses = [
    redirected, reply("{}", 200, json, origin + "/other"), reply("{}", 200, { "Content-Type": "text/html" }),
    reply(null), reply("{"), reply(new Uint8Array([0xff])),
    reply("{}", 200, { ...json, "Content-Length": "262145" }),
    reply("{}", 200, { ...json, "Content-Length": "0, 2" }),
    reply(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(200_000));
        controller.enqueue(new Uint8Array(100_000));
        controller.close();
      },
    })),
  ];
  browser(t, async () => {
    const response = responses.shift();
    if (!response) throw new TypeError("synthetic fetch failure");
    return response;
  });
  const transport = createDeviceTransport();
  const signal = new AbortController().signal;
  const attempts = responses.length + 1;
  for (let index = 0; index < attempts; index++) {
    await assert.rejects(transport.request({ action: "export" }, signal), hasStatus(0));
  }
});

test("rejects abort before fetch and during body read", async t => {
  const controller = new AbortController();
  const fetch = t.mock.fn<typeof window.fetch>(async () => reply(new ReadableStream({
    pull(stream) {
      controller.abort();
      stream.enqueue(new TextEncoder().encode("{}"));
      stream.close();
    },
  }, { highWaterMark: 0 })));
  browser(t, fetch);
  const transport = createDeviceTransport();
  await assert.rejects(transport.request({ action: "export" }, AbortSignal.abort()), hasStatus(0));
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(transport.request({ action: "export" }, controller.signal), hasStatus(0));
  assert.equal(fetch.mock.callCount(), 1);
});
