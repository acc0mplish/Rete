import assert from "node:assert/strict";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { createMemorySessionChatPair, createSessionChat } from "../src/lib/session-chat.ts";
import type { SessionChatAccess } from "../src/lib/session-chat-policy.ts";

const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};
const denied = { ...access, organizationAllows: false };

function pairedChats(t: TestContext) {
  const [first, second] = createMemorySessionChatPair();
  const host = createSessionChat({
    sessionId: "session", localPeerId: "host", remotePeerId: "controller", role: "host",
  }, access, first);
  const controller = createSessionChat({
    sessionId: "session", localPeerId: "controller", remotePeerId: "host", role: "controller",
  }, access, second);
  t.after(() => { host.close(); controller.close(); });
  assert.equal(host.send("Private"), true);
  const chats = [host, controller];
  const snapshots = () => chats.map(chat => chat.getSnapshot());
  const revoked = snapshots().map(({ generation }) => ({
    available: false, generation: generation + 1, messages: [],
  }));
  return { chats, snapshots, revoked };
}

test("resubscribing during delivery and revocation runs once per notification", t => {
  const { chats, snapshots, revoked } = pairedChats(t);
  const [host, controller] = chats;
  let calls = 0;
  function resubscribe() {
    unsubscribe();
    // Bound the regression so a live Set iterator fails instead of hanging.
    if (++calls <= 3) unsubscribe = controller.subscribe(resubscribe);
  }
  let unsubscribe = controller.subscribe(resubscribe);
  let otherCalls = 0;
  controller.subscribe(() => { otherCalls++; });
  assert.equal(host.send("Second"), true);
  assert.deepEqual([calls, otherCalls], [1, 1]);
  host.setAccess(denied);
  assert.deepEqual([calls, otherCalls], [2, 2]);
  assert.deepEqual(snapshots(), revoked);
  unsubscribe();
  host.setAccess(access);
  assert.deepEqual([calls, otherCalls], [2, 3]);
});

for (const actor of [0, 1]) {
  for (const observer of [0, 1]) {
    const sides = `actor ${actor}, observer ${observer}`;
    test(`policy denial invalidates both generations before synchronous re-enable (${sides})`, t => {
      const { chats, snapshots, revoked } = pairedChats(t);
      let during: ReturnType<typeof snapshots> | undefined;
      const unsubscribe = chats[observer].subscribe(() => {
        unsubscribe();
        during = snapshots();
        chats[actor].setAccess(access);
      });
      chats[actor].setAccess(denied);
      assert.deepEqual(during, revoked);
      assert.deepEqual(snapshots(), revoked.map(({ generation }) => ({
        available: true, generation: generation + 1, messages: [],
      })));
      assert.equal(chats[actor].send("Fresh"), true);
    });

    for (const action of ["close", "deny"]) {
      test(`${action} invalidates both sides before a throwing observer (${sides})`, t => {
        const { chats, snapshots, revoked } = pairedChats(t);
        const observed: ReturnType<typeof snapshots>[] = [];
        chats[observer].subscribe(() => {
          observed.push(snapshots());
          throw new Error("Observer failed");
        });
        const notified = [0, 0];
        chats.forEach((chat, index) => chat.subscribe(() => { notified[index]++; }));
        if (action === "close") chats[actor].close();
        else chats[actor].setAccess(denied);
        assert.deepEqual(observed, [revoked]);
        assert.deepEqual(notified, [1, 1]);
        assert.deepEqual(snapshots(), revoked);
        for (const chat of chats) assert.equal(chat.send("Blocked"), false);
      });
    }
  }
}
