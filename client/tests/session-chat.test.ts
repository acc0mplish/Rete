import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createMemorySessionChatPair, createSessionChat } from "../src/lib/session-chat.ts";
import { SESSION_CHAT_LIMITS } from "../src/lib/session-chat-history.ts";
import type { SessionChatAccess, SessionChatIdentity } from "../src/lib/session-chat-policy.ts";

const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};
const hostIdentity: SessionChatIdentity = {
  sessionId: "session", localPeerId: "host", remotePeerId: "controller", role: "host",
};
const controllerIdentity: SessionChatIdentity = {
  sessionId: "session", localPeerId: "controller", remotePeerId: "host", role: "controller",
};

function pair(t: TestContext, controllerPatch: Partial<SessionChatIdentity> = {},
  controllerAccess = access, hostAccess = access) {
  let time = 100;
  const endpoints = createMemorySessionChatPair();
  const host = createSessionChat(hostIdentity, hostAccess, endpoints[0], () => time);
  assert.equal(host.getSnapshot().available, false);
  assert.equal(host.send("Before negotiation"), false);
  const controller = createSessionChat({ ...controllerIdentity, ...controllerPatch },
    controllerAccess, endpoints[1], () => time);
  t.after(() => { host.close(); controller.close(); });
  return {
    host, controller,
    advance(ms: number) { time += ms; host.refresh(); controller.refresh(); },
  };
}

test("exchanges literal text both ways and audits aggregate counts", t => {
  const { host, controller } = pair(t);
  const text = '<img src=x onerror="bad()">\n안녕하세요';
  assert.equal(host.send(text), true);
  assert.equal(controller.send("Reply"), true);
  assert.deepEqual(host.getSnapshot().messages.map(({ direction, text }) => [direction, text]),
    [["sent", text], ["received", "Reply"]]);
  assert.deepEqual(controller.getSnapshot().messages.map(({ direction, text }) => [direction, text]),
    [["received", text], ["sent", "Reply"]]);
  assert.deepEqual(host.getAuditCounts(), { sent: 1, received: 1, rejected: 1, cleared: 0 });
});

test("rejects wrong session, sender, recipient, role, blank and self-pair identities", t => {
  const identityPatches: Partial<SessionChatIdentity>[] = [
    { sessionId: "other" }, { sessionId: "" }, { localPeerId: "third" },
    { remotePeerId: "third" }, { role: "host" }, { localPeerId: "host" },
  ];
  for (const patch of identityPatches) {
    const { host, controller } = pair(t, patch);
    for (const chat of [host, controller]) {
      assert.equal(chat.getSnapshot().available, false);
      assert.equal(chat.send("Blocked"), false);
      assert.deepEqual(chat.getSnapshot().messages, []);
    }
  }
  const [first, second] = createMemorySessionChatPair();
  const host = createSessionChat({ ...hostIdentity, remotePeerId: "host" }, access, first);
  const controller = createSessionChat({ ...controllerIdentity, localPeerId: "host" }, access, second);
  t.after(() => { host.close(); controller.close(); });
  assert.equal(host.getSnapshot().available, false);
  assert.equal(controller.getSnapshot().available, false);
});

test("each access condition on either end blocks the pair", t => {
  const denied: Partial<SessionChatAccess>[] = [
    { includedInBuild: false }, { enabled: false }, { organizationAllows: false },
    { tier: "other" }, { localSupportsChat: false }, { remoteSupportsChat: false },
  ];
  for (const patch of denied) {
    const restricted = { ...access, ...patch };
    for (const [a, b] of [[access, restricted], [restricted, access]]) {
      const { host, controller } = pair(t, {}, b, a);
      for (const chat of [host, controller]) {
        assert.equal(chat.getSnapshot().available, false);
        assert.equal(chat.send("Denied"), false);
        assert.deepEqual(chat.getSnapshot().messages, []);
      }
    }
  }
});

test("revocation and session close clear both histories immediately", t => {
  const { host, controller } = pair(t);
  assert.equal(controller.send("Before revocation"), true);
  host.setAccess({ ...access, organizationAllows: false });
  for (const chat of [host, controller]) {
    assert.equal(chat.getSnapshot().available, false);
    assert.equal(chat.send("After revocation"), false);
    assert.deepEqual(chat.getSnapshot().messages, []);
  }
  host.setAccess(access);
  assert.deepEqual(host.getSnapshot().messages, []);
  assert.equal(host.send("After re-enable"), true);
  controller.close();
  controller.setAccess(access);
  for (const chat of [host, controller]) {
    assert.equal(chat.getSnapshot().available, false);
    assert.deepEqual(chat.getSnapshot().messages, []);
  }
});

test("enforces text and history bounds and expires messages at their own deadlines", t => {
  const { host, controller, advance } = pair(t);
  const { messageLength, messages, retentionMs } = SESSION_CHAT_LIMITS;
  assert.equal(host.send(" \n "), false);
  assert.equal(host.send("a".repeat(messageLength + 1)), false);
  assert.deepEqual(controller.getSnapshot().messages, []);
  assert.equal(host.send("a".repeat(messageLength)), true);
  for (let index = 0; index < messages; index++) assert.equal(host.send(String(index)), true);
  for (const chat of [host, controller]) {
    assert.equal(chat.getSnapshot().messages.length, messages);
    assert.equal(chat.getSnapshot().messages[0].text, "0");
  }
  advance(1);
  assert.equal(controller.send("Later"), true);
  advance(retentionMs - 2);
  assert.equal(host.getSnapshot().messages.length, messages);
  advance(1);
  for (const chat of [host, controller]) {
    assert.deepEqual(chat.getSnapshot().messages.map(message => message.text), ["Later"]);
  }
  advance(1);
  assert.deepEqual(controller.getSnapshot().messages, []);
  assert.deepEqual(host.getSnapshot().messages, []);
});

test("clear removes only the caller's history and permits a new exchange", t => {
  const { host, controller } = pair(t);
  assert.equal(host.send("First"), true);
  controller.clear();
  assert.deepEqual(controller.getSnapshot().messages, []);
  assert.equal(host.getSnapshot().messages.length, 1);
  assert.equal(controller.send("Second"), true);
  assert.deepEqual(controller.getSnapshot().messages.map(message => message.text), ["Second"]);
});

test("endpoint rejection or failure leaves no sent entry", t => {
  const [first, second] = createMemorySessionChatPair();
  let fail = false;
  const host = createSessionChat(hostIdentity, access, {
    ...first,
    send() {
      if (fail) throw new Error("Delivery failed");
      return false;
    },
  });
  const controller = createSessionChat(controllerIdentity, access, second);
  t.after(() => { host.close(); controller.close(); });
  assert.equal(host.getSnapshot().available, true);
  assert.equal(host.send("Rejected"), false);
  fail = true;
  assert.equal(host.send("Failed"), false);
  assert.deepEqual(host.getSnapshot().messages, []);
  assert.deepEqual(controller.getSnapshot().messages, []);
});
