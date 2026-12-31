import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionChatSurface } from "../src/lib/session-chat-surface.ts";
import type { SessionChatAccess, SessionChatRole } from "../src/lib/session-chat-policy.ts";

const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};

async function waitFor(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out: " + label);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function options(role: SessionChatRole, peer: SessionChatRole, port: MessagePort, account: string) {
  return {
    port, generation: 1, access, approved: true,
    identity: {
      sessionId: "ui159", role,
      localPeerId: role + account, remotePeerId: peer + account,
    },
  };
}

test("revocation closes the current chat and only a fresh port revives the surface", async () => {
  const host = createSessionChatSurface();
  const controller = createSessionChatSurface();
  const first = new MessageChannel();
  const hostHandle = host.replace(options("host", "controller", first.port1, "-one"));
  const controllerHandle = controller.replace(options("controller", "host", first.port2, "-one"));
  let controllerChanges = 0;
  const off = controller.binding.subscribe(() => { controllerChanges++; });
  try {
    await waitFor(() => host.binding.getSnapshot().state === "live"
      && controller.binding.getSnapshot().state === "live", "initial live surface");
    const liveHost = host.binding.getSnapshot();
    const liveController = controller.binding.getSnapshot();
    if (liveHost.state !== "live" || liveController.state !== "live") throw new Error("expected live snapshots");
    assert.equal(liveHost.chat.send("hello"), true);
    await waitFor(() => liveController.chat.getSnapshot().messages.length === 1, "message delivery");
    const oldHostChat = liveHost.chat;
    const oldControllerChat = liveController.chat;

    controllerHandle.setAccess({ ...access, organizationAllows: false });
    assert.equal(controller.binding.getSnapshot().state, "revoked");
    assert.ok(controllerChanges >= 1);
    assert.deepEqual(oldControllerChat.getSnapshot().messages, []);
    assert.equal(oldControllerChat.send("revoked"), false);

    await waitFor(() => host.binding.getSnapshot().state === "revoked", "peer revocation");
    assert.deepEqual(oldHostChat.getSnapshot().messages, []);
    assert.equal(oldHostChat.send("revoked"), false);

    // Re-approving the withdrawn identity must not revive its closed port.
    controllerHandle.setApproved(false);
    controllerHandle.setApproved(true);
    controllerHandle.setAccess(access);
    assert.equal(controller.binding.getSnapshot().state, "revoked");
    assert.deepEqual(oldControllerChat.getSnapshot().messages, []);

    const second = new MessageChannel();
    const nextHost = host.replace(options("host", "controller", second.port1, "-one"));
    const nextController = controller.replace(options("controller", "host", second.port2, "-one"));
    await waitFor(() => host.binding.getSnapshot().state === "live"
      && controller.binding.getSnapshot().state === "live", "replacement live surface");
    const replaced = host.binding.getSnapshot();
    if (replaced.state !== "live") throw new Error("expected replacement live snapshot");
    assert.notEqual(replaced.revision, liveHost.revision);
    assert.equal(oldHostChat.send("stale"), false);
    assert.deepEqual(oldHostChat.getSnapshot().messages, []);
    assert.equal(replaced.chat.send("fresh"), true);
    const freshController = controller.binding.getSnapshot();
    if (freshController.state !== "live") throw new Error("expected fresh controller snapshot");
    await waitFor(() => freshController.chat.getSnapshot().messages.length === 1, "fresh message");
    nextHost.setApproved(true);
    nextController.setApproved(true);
  } finally {
    off();
    host.disconnect();
    controller.disconnect();
  }
  assert.equal(host.binding.getSnapshot().state, "hidden");
  assert.equal(controller.binding.getSnapshot().state, "hidden");
});

test("pagehide clears the live surface while a StrictMode remount keeps it mounted", async () => {
  const host = createSessionChatSurface();
  const controller = createSessionChatSurface();
  const channel = new MessageChannel();
  host.replace(options("host", "controller", channel.port1, "-two"));
  controller.replace(options("controller", "host", channel.port2, "-two"));
  try {
    await waitFor(() => host.binding.getSnapshot().state === "live"
      && controller.binding.getSnapshot().state === "live", "live surface");
    const page = new EventTarget() as unknown as Window;
    const unmountFirst = host.binding.mount(page);
    // React StrictMode immediately disconnects and reconnects effects.
    unmountFirst();
    const unmountSecond = host.binding.mount(page);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const live = host.binding.getSnapshot();
    if (live.state !== "live") throw new Error("expected live snapshot after remount");

    page.dispatchEvent(new Event("pagehide"));
    assert.equal(host.binding.getSnapshot().state, "hidden");
    assert.deepEqual(live.chat.getSnapshot().messages, []);
    assert.equal(live.chat.send("after hide"), false);
    await waitFor(() => controller.binding.getSnapshot().state !== "live", "peer hidden after pagehide");
    unmountSecond();
  } finally {
    host.disconnect();
    controller.disconnect();
  }
});
