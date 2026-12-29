import assert from "node:assert/strict";
import { test } from "node:test";
import { watchGuestView } from "../src/lib/guest-view-liveness.ts";
import { requestGuestView } from "../src/lib/guest-view.ts";

const headers = { "X-Fixture-Revision": "7" };
const denied = { status: "denied" };
const frame = { status: "frame", sequence: 1, column: 5, row: 3 };

test("guest transport binds the action to its revision in a credential-free relative POST", async () => {
  const { signal } = new AbortController();
  const send: typeof fetch = async (input, init) => {
    assert.equal(input, "/api/guest-view");
    assert.deepEqual(init, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: '{"action":"join"}',
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      mode: "same-origin",
      referrerPolicy: "no-referrer",
      signal,
    });
    return Response.json({ status: "joined" }, { headers });
  };
  assert.deepEqual(await requestGuestView("join", signal, 7, send), { status: "joined", revision: 7 });
  assert.deepEqual(await requestGuestView("leave", signal, 7,
    async () => Response.json({ status: "left" }, { headers })), { status: "left" });
});

test("guest refresh accepts a bounded tile and stops delivering it after gate withdrawal", async () => {
  let allowed = true;
  const { signal } = new AbortController();
  const send: typeof fetch = async () => Response.json(allowed ? frame : denied, { headers });
  assert.deepEqual(await requestGuestView("frame", signal, 7, send), { ...frame, revision: 7 });
  assert.deepEqual(await requestGuestView("frame", signal, 8, send), denied);
  allowed = false;
  assert.deepEqual(await requestGuestView("frame", signal, 7, send), denied);
});

test("guest transport rejects invalid JSON, mismatched status, excess fields and invalid tiles", async () => {
  const { signal } = new AbortController();
  for (const response of [
    new Response("{"),
    Response.json(frame, { status: 201 }),
    Response.json(null),
    Response.json([frame]),
    Response.json({ status: "joined" }),
    Response.json({ ...frame, extra: true }),
    Response.json({ ...frame, sequence: 0 }),
    Response.json({ ...frame, sequence: Number.MAX_SAFE_INTEGER + 1 }),
    Response.json({ ...frame, column: 6 }),
    Response.json({ ...frame, row: -1 }),
    Response.json({ ...frame, row: 1.5 }),
    Response.json({ ...frame, row: "1" }),
  ]) {
    response.headers.set("X-Fixture-Revision", "7");
    assert.deepEqual(await requestGuestView("frame", signal, 7, async () => response), denied);
  }
});

test("guest transport discards a late tile after cancellation, even during JSON parsing", async () => {
  const operation = new AbortController();
  let finish!: (value: unknown) => void;
  let started!: () => void;
  const parsing = new Promise<void>(resolve => { started = resolve; });
  const body = new Promise(resolve => { finish = resolve; });
  const response = new Response();
  response.json = () => {
    started();
    return body;
  };
  const pending = requestGuestView("frame", operation.signal, 7, async () => response);
  await parsing;
  operation.abort();
  finish(frame);
  assert.deepEqual(await pending, denied);
  let calls = 0;
  assert.deepEqual(await requestGuestView("frame", operation.signal, 7, async () => {
    calls += 1;
    return Response.json(frame);
  }), denied);
  assert.equal(calls, 0);
});

test("a reused authority reply is terminal even if the next frame is well formed", async () => {
  let reply = "";
  let denials = 0;
  const watch = watchGuestView(7, () => { denials++; }, async (revision, sequence, nonce) => {
    assert.equal(revision, 7);
    if (sequence === 0) return nonce;
    reply ||= nonce;
    return reply;
  });
  assert.equal(await watch.present(1), true);
  assert.equal(await watch.present(2), false);
  assert.equal(await watch.present(3), false);
  assert.equal(denials, 1);
});

test("a stopped observer ignores a late success and broker failures end viewing", async () => {
  let denials = 0;
  const deny = () => { denials++; };
  const watch = watchGuestView(1, deny, async (_, __, nonce) => nonce);
  const pending = watch.present(1);
  watch.stop();
  assert.equal(await pending, false);
  assert.equal(denials, 0);
  const unavailable = watchGuestView(2, deny, async () => { throw new Error("offline"); });
  assert.equal(await unavailable.present(1), false);
  assert.equal(denials, 1);
});

test("idle viewing ends on an unresponsive fixture broker", async () => {
  let ended!: () => void;
  const terminal = new Promise<void>(resolve => { ended = resolve; });
  const watch = watchGuestView(1, ended, () => new Promise(() => {}));
  await terminal;
  assert.equal(await watch.present(1), false);
});

test("a valid presentation answer held across revocation cannot display a tile", async () => {
  let live = true;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let denials = 0;
  const watch = watchGuestView(9, () => { denials++; }, async (_, sequence, nonce) => {
    const reply = live ? nonce : false;
    if (sequence) await gate;
    return reply;
  });
  const pending = watch.present(1);
  live = false;
  release();
  assert.equal(await pending, false);
  assert.equal(denials, 1);
});
