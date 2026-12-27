import assert from "node:assert/strict";
import { test } from "node:test";
import { compareLogoutSession, openSessionChannel } from "./sessionChannel.ts";

const target = { revision: "a".repeat(32), scopeRevision: "scope-a" };

test("only the same login and scope qualify for a logout retry", () => {
  assert.equal(compareLogoutSession(target, { ...target }), "same");
  assert.equal(compareLogoutSession(target, { ...target, revision: "b".repeat(32) }), "changed");
  assert.equal(compareLogoutSession(target, { ...target, scopeRevision: "scope-b" }), "changed");
  assert.equal(compareLogoutSession(target, null, 401), "signed-out");
  for (const status of [403, 409, 503, undefined]) {
    assert.equal(compareLogoutSession(target, null, status), "unknown");
  }
});

class TestChannel extends EventTarget {
  sent: unknown[] = [];
  fail?: "listen" | "send" | "close";

  override addEventListener(...args: Parameters<EventTarget["addEventListener"]>) {
    if (this.fail === "listen") throw new Error("listen");
    super.addEventListener(...args);
  }

  postMessage(data: unknown) {
    if (this.fail === "send") throw new Error("send");
    this.sent.push(data);
  }

  close() {
    if (this.fail === "close") throw new Error("close");
  }

  emit(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }
}

test("session channel only accepts the signal strings and never echoes", () => {
  const transport = new TestChannel();
  const received: string[] = [];
  const channel = openSessionChannel(signal => received.push(signal), () => transport);
  for (const data of [null, "other", { type: "logout" }, "logout", "sign-in"]) transport.emit(data);
  assert.deepEqual(received, ["logout", "sign-in"]);
  assert.deepEqual(transport.sent, []);
  channel.send("sign-in");
  channel.send("logout");
  assert.deepEqual(transport.sent, ["sign-in", "logout"]);
  channel.close();
  transport.emit("logout");
  assert.deepEqual(received, ["logout", "sign-in"]);
});

test("channel failures do not propagate to session handling", () => {
  const receive = () => assert.fail("closed channel delivered a signal");
  const unavailable = openSessionChannel(receive, () => { throw new Error("connect"); });
  unavailable.send("sign-in");
  unavailable.close();
  for (const fail of ["listen", "send", "close"] as const) {
    const transport = new TestChannel();
    transport.fail = fail;
    const channel = openSessionChannel(receive, () => transport);
    channel.send("logout");
    channel.close();
    transport.emit("logout");
  }
});
