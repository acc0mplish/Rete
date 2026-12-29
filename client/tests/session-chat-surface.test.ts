import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionChatSurface } from "../src/lib/session-chat-surface.ts";
import type { SessionChatAccess, SessionChatRole } from "../src/lib/session-chat-policy.ts";

const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};

function live(surface: ReturnType<typeof createSessionChatSurface>) {
  const snapshot = surface.binding.getSnapshot();
  assert.ok(snapshot.state === "live");
  return snapshot;
}

function waitFor(surface: ReturnType<typeof createSessionChatSurface>, predicate: () => boolean) {
  if (predicate()) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      detachSurface();
      detachChat?.();
      reject(new Error("Expected chat surface transition"));
    }, 1000);
    const check = () => {
      if (!predicate()) return;
      clearTimeout(timeout);
      detachSurface();
      detachChat?.();
      resolve();
    };
    const detachSurface = surface.binding.subscribe(check);
    const snapshot = surface.binding.getSnapshot();
    const detachChat = snapshot.state === "live" ? snapshot.chat.subscribe(check) : undefined;
  });
}

test("trusted port replacement closes the previous identity and revocation clears both histories", async () => {
  const host = createSessionChatSurface();
  const controller = createSessionChatSurface();
  function connect(account: string, approved: boolean) {
    const { port1, port2 } = new MessageChannel();
    const options = (role: SessionChatRole, peer: SessionChatRole, port: MessagePort) => ({
      port, generation: 1, access, approved: role === "controller" || approved,
      identity: { sessionId: "session", role, localPeerId: role + account, remotePeerId: peer + account },
    });
    return [
      host.replace(options("host", "controller", port1)),
      controller.replace(options("controller", "host", port2)),
    ] as const;
  }

  try {
    const [initial] = connect("-one", false);
    assert.equal(host.binding.getSnapshot().state, "hidden");
    assert.equal(controller.binding.getSnapshot().state, "hidden");
    initial.setApproved(true);
    for (const surface of [host, controller]) {
      await waitFor(surface, () => surface.binding.getSnapshot().state === "live");
    }
    const old = live(host);
    const oldController = live(controller);
    assert.ok(old.chat.send("first identity"));
    await waitFor(controller, () => oldController.chat.getSnapshot().messages.length === 1);

    const [, nextController] = connect("-two", true);
    assert.equal(old.chat.send("stale send"), false);
    assert.equal(oldController.chat.send("stale reply"), false);
    assert.deepEqual(old.chat.getSnapshot().messages, []);
    assert.deepEqual(oldController.chat.getSnapshot().messages, []);
    initial.setApproved(false);
    for (const surface of [host, controller]) {
      await waitFor(surface, () => surface.binding.getSnapshot().state === "live");
      assert.deepEqual(live(surface).chat.getSnapshot().messages, []);
    }
    const next = live(host);
    assert.notEqual(next.revision, old.revision);
    assert.ok(next.chat.send("second identity"));
    nextController.setAccess({ ...access, organizationAllows: false });
    assert.equal(controller.binding.getSnapshot().state, "revoked");
    await waitFor(host, () => host.binding.getSnapshot().state === "revoked");
    assert.deepEqual(next.chat.getSnapshot().messages, []);
    assert.equal(next.chat.send("revoked send"), false);
    nextController.setAccess(access);
    assert.equal(controller.binding.getSnapshot().state, "revoked");
  } finally {
    host.disconnect();
    controller.disconnect();
  }
});
