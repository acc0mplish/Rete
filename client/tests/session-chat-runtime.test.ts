import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalSessionChatRuntime } from "../src/lib/session-chat-runtime.ts";
import { createMemorySessionChatPair, createSessionChat } from "../src/lib/session-chat.ts";
import type { SessionChatReceiver } from "../src/lib/session-chat.ts";
import type { SessionChatAccess } from "../src/lib/session-chat-policy.ts";
import { SESSION_CHAT_LIMITS } from "../src/lib/session-chat-history.ts";

const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};
const identities = { sessionId: "synthetic", hostPeerId: "host", controllerPeerId: "controller" };
const denials: Partial<SessionChatAccess>[] = [
  { includedInBuild: false }, { enabled: false }, { organizationAllows: false },
  { tier: "other" }, { localSupportsChat: false }, { remoteSupportsChat: false },
];

for (const role of ["host", "controller"] as const) {
  for (const denial of denials) {
    test(`${role} pair lifecycle for ${JSON.stringify(denial)}`, t => {
      const runtime = createLocalSessionChatRuntime({
        ...identities,
        hostAccess: role === "host" ? { ...access, ...denial } : access,
        controllerAccess: role === "controller" ? { ...access, ...denial } : access,
      });
      t.after(runtime.close);
      const { host, controller } = runtime;
      const actor = runtime[role];
      for (const chat of [host, controller]) {
        assert.equal(chat.getSnapshot().available, false);
        assert.equal(chat.send("Initially blocked"), false);
      }
      actor.setAccess(access);
      assert.equal(host.send("Host message"), true);
      assert.equal(controller.send("Controller message"), true);
      const before = [host, controller].map(chat => chat.getSnapshot().generation);
      actor.setAccess({ ...access, ...denial });
      [host, controller].forEach((chat, index) => {
        assert.deepEqual(chat.getSnapshot(), {
          available: false, messages: [], generation: before[index] + 1,
        });
        assert.equal(chat.send("Revoked"), false);
      });
      actor.setAccess(access);
      [host, controller].forEach((chat, index) => {
        assert.deepEqual(chat.getSnapshot(), {
          available: true, messages: [], generation: before[index] + 2,
        });
      });
    });
  }
}

test("runtime retains only live history and clears both peers on close", t => {
  let time = 0;
  const runtime = createLocalSessionChatRuntime({
    ...identities, hostAccess: access, controllerAccess: access,
  }, () => time);
  t.after(runtime.close);
  assert.equal(runtime.host.send("Expiring"), true);
  time += SESSION_CHAT_LIMITS.retentionMs;
  for (const chat of [runtime.host, runtime.controller]) {
    chat.refresh();
    assert.deepEqual(chat.getSnapshot().messages, []);
  }
  assert.equal(runtime.controller.send("Before close"), true);
  runtime.close();
  for (const chat of [runtime.host, runtime.controller]) {
    assert.equal(chat.getSnapshot().available, false);
    assert.deepEqual(chat.getSnapshot().messages, []);
    assert.equal(chat.send("After close"), false);
  }
});

test("captured receive events cannot cross denial and restoration", t => {
  const [first, second] = createMemorySessionChatPair();
  let receiver!: SessionChatReceiver;
  const host = createSessionChat({
    sessionId: "synthetic", localPeerId: "host", remotePeerId: "controller", role: "host",
  }, access, {
    ...first,
    attach(value) { receiver = value; return first.attach(value); },
  });
  t.after(host.close);
  const controller = createSessionChat({
    sessionId: "synthetic", localPeerId: "controller", remotePeerId: "host", role: "controller",
  }, access, second);
  t.after(controller.close);
  const lateReceive = receiver.receive;
  controller.setAccess({ ...access, localSupportsChat: false });
  assert.equal(lateReceive("While denied"), false);
  controller.setAccess(access);
  assert.equal(lateReceive("After restoration"), false);
  assert.deepEqual(host.getSnapshot().messages, []);
  assert.equal(controller.send("Fresh"), true);
  assert.deepEqual(host.getSnapshot().messages.map(message => message.text), ["Fresh"]);
  const receiveBeforeClose = receiver.receive;
  host.close();
  assert.equal(receiveBeforeClose("After close"), false);
});
