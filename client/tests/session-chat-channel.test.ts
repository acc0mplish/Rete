import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionChatChannel } from "../src/lib/session-chat-channel.ts";
import type { SessionChatIdentity } from "../src/lib/session-chat-policy.ts";

const host: SessionChatIdentity = {
  sessionId: "synthetic", localPeerId: "host-account", remotePeerId: "controller-account", role: "host",
};
const controller: SessionChatIdentity = {
  sessionId: host.sessionId, localPeerId: host.remotePeerId, remotePeerId: host.localPeerId, role: "controller",
};

test("channel binds both accounts, role, session and generation", () => {
  const local = createSessionChatChannel({ generation: 2, identity: host });
  const remote = createSessionChatChannel({ generation: 2, identity: controller });
  const approval = remote.encode({ kind: "approve" });
  assert.equal(local.matchesLocal(host), true);
  assert.equal(local.matchesLocal(controller), false);
  assert.deepEqual(local.decode(approval), { kind: "approve" });
  for (const mismatch of [
    { localPeerId: "wrong-account" }, { remotePeerId: "wrong-account" },
    { sessionId: "different-session" }, { role: "host" }, { generation: 1 },
  ]) {
    for (const kind of ["approve", "text", "close"]) {
      assert.equal(local.decode({ ...approval, kind, text: "Synthetic", sequence: 1, ...mismatch }), undefined);
    }
  }
  assert.equal(local.decode(local.encode({ kind: "approve" })), undefined);
});

test("channel enforces existing chat text limits and positive safe sequences", () => {
  const local = createSessionChatChannel({ generation: 1, identity: host });
  const remote = createSessionChatChannel({ generation: 1, identity: controller });
  const text = "x".repeat(1024);
  const frame = remote.encode({ kind: "text", sequence: 1, text });
  assert.deepEqual(local.decode(frame), { kind: "text", sequence: 1, text });
  for (const invalid of [
    null, 42, {}, { ...frame, kind: "unknown" }, { ...frame, text: " " },
    { ...frame, text: text + "x" }, { ...frame, text: ["Synthetic"] },
    ...[0, -1, 0.5, "1", Infinity, Number.MAX_SAFE_INTEGER + 1].map(sequence => ({ ...frame, sequence })),
  ]) assert.equal(local.decode(invalid), undefined);
  assert.throws(() => createSessionChatChannel({ generation: 0, identity: host }));
  assert.throws(() => createSessionChatChannel({
    generation: 1, identity: { ...host, remotePeerId: host.localPeerId },
  }));
});
