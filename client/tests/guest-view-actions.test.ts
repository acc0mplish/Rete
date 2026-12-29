import assert from "node:assert/strict";
import { test } from "node:test";
import { requestGuestAction } from "../src/lib/guest-view-actions.ts";
import type { GuestFrame } from "../src/lib/guest-view.ts";

const frame: GuestFrame = { status: "frame", revision: 415, sequence: 2, column: 1, row: 0 };
const receipt = { action: "basic-indicator", decision: "allow", reason: "approved" };
const dto = { sequence: 2, receipt };

function response(body: unknown, revision = "415", status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "X-Fixture-Revision": revision } });
}

test("sends only an action and frame sequence to the fixed same-origin endpoint", async () => {
  const signal = new AbortController().signal;
  const send: typeof fetch = async (url, options) => {
    assert.equal(url, "/api/guest-view/action");
    assert.equal(options?.method, "POST");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.equal(options.redirect, "error");
    assert.equal(options.mode, "same-origin");
    assert.equal(options.referrerPolicy, "no-referrer");
    assert.equal(options.signal, signal);
    assert.deepEqual(options.headers, { "Content-Type": "application/json", "X-Fixture-Revision": "415" });
    assert.deepEqual(JSON.parse(String(options.body)), { kind: "basic-indicator", sequence: 2 });
    return response(dto);
  };
  assert.deepEqual(await requestGuestAction("basic-indicator", frame, signal, send), receipt);
});

test("rejects stale, mismatched, privileged and malformed action replies", async () => {
  for (const reply of [
    () => response(dto, "414"),
    () => response(dto, "415", 403),
    () => response({ ...dto, sequence: 1 }),
    () => response({ ...dto, credential: "synthetic" }),
    () => response({ ...dto, receipt: { ...receipt, extra: true } }),
    () => response({ ...dto, receipt: { ...receipt, action: "file" } }),
    () => response({ ...dto, receipt: { ...receipt, reason: "approval-required" } }),
    () => response({ ...dto, receipt: [{ ...receipt }] }),
  ]) {
    assert.equal(await requestGuestAction("basic-indicator", frame, new AbortController().signal, async () => reply()),
      undefined);
  }
  const denied = { action: "shell", decision: "deny", reason: "outside-web-grade" };
  assert.deepEqual(await requestGuestAction("shell", frame, new AbortController().signal,
    async () => response({ sequence: 2, receipt: denied })), denied);
});

test("discards successful delivery after cancellation", async () => {
  const controller = new AbortController();
  const result = requestGuestAction("basic-indicator", frame, controller.signal, async () => {
    controller.abort();
    return response(dto);
  });
  assert.equal(await result, undefined);
});
