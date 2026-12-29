import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionChatChannel } from "../src/lib/session-chat-channel.ts";
import { createLocalSessionChatPortRuntime } from "../src/lib/session-chat-runtime.ts";
import type { SessionChatAccess, SessionChatIdentity } from "../src/lib/session-chat-policy.ts";

const host: SessionChatIdentity = {
  sessionId: "synthetic", localPeerId: "host-account", remotePeerId: "controller-account", role: "host",
};
const controller: SessionChatIdentity = {
  sessionId: host.sessionId, localPeerId: host.remotePeerId, remotePeerId: host.localPeerId, role: "controller",
};
const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};
type Chat = ReturnType<typeof createLocalSessionChatPortRuntime>;

function wait(chat: Chat, condition: () => boolean) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error("Chat state did not arrive"));
    }, 1000);
    const check = () => {
      if (!condition()) return;
      clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const unsubscribe = chat.subscribe(check);
    check();
  });
}

function pair() {
  const { port1, port2 } = new MessageChannel();
  const first = createLocalSessionChatPortRuntime({ port: port1, identity: host, generation: 1,
    access, approved: true });
  const second = createLocalSessionChatPortRuntime({ port: port2, identity: controller, generation: 1,
    access, approved: false });
  return { first, second, close() { first.close(); second.close(); } };
}

const denials: Partial<SessionChatAccess>[] = [
  { includedInBuild: false }, { enabled: false }, { organizationAllows: false },
  { tier: "other" }, { localSupportsChat: false }, { remoteSupportsChat: false },
];

for (const side of ["first", "second"] as const) {
  for (const denial of denials) {
    test(`${side} withdrawal clears both endpoints for ${JSON.stringify(denial)}`, async t => {
      const peers = pair();
      t.after(peers.close);
      const { first, second } = peers;
      assert.equal(first.send("Before approval"), false);
      second.setApproved(true);
      await Promise.all([first, second].map(chat => wait(chat, () => chat.getSnapshot().available)));
      const actor = peers[side];
      const peer = side === "first" ? second : first;
      assert.equal(actor.send("Synthetic message"), true);
      await wait(peer, () => peer.getSnapshot().messages.length === 1);
      actor.setAccess({ ...access, ...denial });
      assert.equal(actor.getSnapshot().available, false);
      actor.setAccess(access);
      await wait(peer, () => !peer.getSnapshot().available);
      for (const chat of [actor, peer]) {
        assert.deepEqual(chat.getSnapshot().messages, []);
        assert.equal(chat.send("After withdrawal"), false);
      }
    });
  }
}

test("port rejects stale approvals, stale closes, gaps, duplicates and oversized frames", async t => {
  const { port1, port2 } = new MessageChannel();
  const chat = createLocalSessionChatPortRuntime({
    port: port1, identity: host, generation: 2, access, approved: true,
  });
  t.after(() => { chat.close(); port2.close(); });
  const remote = createSessionChatChannel({ identity: controller, generation: 2 });
  const approval = remote.encode({ kind: "approve" });
  const text = (sequence: number, body: string) => remote.encode({ kind: "text", sequence, text: body });
  const post = (frame: unknown) => port2.postMessage(frame);
  post({ ...approval, generation: 1 });
  post({ ...approval, localPeerId: "wrong-account" });
  post(text(1, "Before matching approval"));
  post(approval);
  await wait(chat, () => chat.getSnapshot().available);
  assert.deepEqual(chat.getSnapshot().messages, []);
  post({ ...approval, generation: 1, kind: "close" });
  post(text(2, "Gap"));
  post(text(1, "x".repeat(1025)));
  post(text(1, "First"));
  post(approval);
  post(text(1, "Duplicate"));
  post({ ...text(2, "Old"), generation: 1 });
  post(text(2, "Second"));
  await wait(chat, () => chat.getSnapshot().messages.some(message => message.text === "Second"));
  assert.deepEqual(chat.getSnapshot().messages.map(message => message.text), ["First", "Second"]);
  chat.setApproved(false);
  chat.setApproved(true);
  assert.deepEqual(chat.getSnapshot().messages, []);
  assert.equal(chat.send("Closed"), false);
});

test("closing either endpoint discards history on the other", async t => {
  const peers = pair();
  t.after(peers.close);
  const { first, second } = peers;
  second.setApproved(true);
  await wait(first, () => first.getSnapshot().available);
  assert.equal(first.send("Before close"), true);
  await wait(second, () => second.getSnapshot().messages.length === 1);
  first.close();
  await wait(second, () => !second.getSnapshot().available);
  assert.deepEqual(first.getSnapshot().messages, []);
  assert.deepEqual(second.getSnapshot().messages, []);
});

test("port chat keeps bounded, expiring in-memory history", async t => {
  let now = 0;
  const { port1, port2 } = new MessageChannel();
  const first = createLocalSessionChatPortRuntime({
    port: port1, identity: host, generation: 1, access, approved: true,
  }, () => now);
  const second = createLocalSessionChatPortRuntime({
    port: port2, identity: controller, generation: 1, access, approved: true,
  }, () => now);
  t.after(() => { first.close(); second.close(); });
  await wait(first, () => first.getSnapshot().available);
  for (let index = 0; index <= 50; index++) assert.equal(first.send(`Synthetic ${index}`), true);
  await wait(second, () => second.getSnapshot().messages.at(-1)?.text === "Synthetic 50");
  for (const chat of [first, second]) {
    assert.equal(chat.getSnapshot().messages.length, 50);
    assert.equal(chat.getSnapshot().messages[0].text, "Synthetic 1");
  }
  now = 5 * 60 * 1000;
  for (const chat of [first, second]) {
    chat.refresh();
    assert.deepEqual(chat.getSnapshot().messages, []);
  }
});
