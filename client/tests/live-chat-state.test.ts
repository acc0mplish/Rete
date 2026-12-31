import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LiveChatState,
  type LiveChatSnapshot,
  type LiveChatTransport,
} from "../src/lib/live-chat-state.ts";

const EPOCH_A = "0123456789abcdef0123456789abcdef";
const EPOCH_B = "fedcba9876543210fedcba9876543210";
const EPOCH_MISMATCH = "ffffffffffffffffffffffffffffffff";
const EPOCH_C = "00112233445566778899aabbccddeeff";

class FakeTransport implements LiveChatTransport {
  isAllowed = true;
  failSends = 0;
  readonly sent: string[] = [];

  allowed(): boolean {
    return this.isAllowed;
  }

  send(frame: string): boolean {
    if (!this.isAllowed) return false;
    if (this.failSends > 0) {
      this.failSends -= 1;
      return false;
    }
    this.sent.push(frame);
    return true;
  }

  frames(): Record<string, unknown>[] {
    return this.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>);
  }
}

function setup(): { chat: LiveChatState; transport: FakeTransport } {
  const transport = new FakeTransport();
  return { chat: new LiveChatState(transport), transport };
}

function invite(chat: LiveChatState, epoch = EPOCH_A): void {
  chat.receive(JSON.stringify({ kind: "invite", epoch }));
}

function ready(chat: LiveChatState, epoch = EPOCH_A): void {
  chat.receive(JSON.stringify({ kind: "ready", epoch }));
}

function remoteText(chat: LiveChatState, epoch: string, seq: number, text: string): void {
  chat.receive(JSON.stringify({ kind: "text", epoch, seq, text }));
}

function remoteClose(chat: LiveChatState, epoch = EPOCH_A): void {
  chat.receive(JSON.stringify({ kind: "close", epoch }));
}

function activate(chat: LiveChatState, epoch = EPOCH_A): void {
  invite(chat, epoch);
  chat.accept();
  ready(chat, epoch);
}

test("invite enters invited state and rejects malformed or mismatched invitations", () => {
  const { chat, transport } = setup();
  const snapshots: LiveChatSnapshot[] = [];
  const unsubscribe = chat.subscribe(() => {
    snapshots.push(chat.getSnapshot());
  });

  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  chat.receive("not json");
  chat.receive(JSON.stringify(["invite", EPOCH_A]));
  chat.receive(JSON.stringify({ kind: "invite", epoch: "short" }));
  chat.receive(JSON.stringify({ kind: "invite", epoch: EPOCH_A.toUpperCase() }));
  ready(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(transport.sent.length, 0);

  invite(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "invited", messages: [] });
  assert.equal(snapshots.length, 1);

  // A repeated invitation for the same epoch is ignored.
  invite(chat, EPOCH_A);
  assert.equal(snapshots.length, 1);

  // A new epoch replaces the pending invitation and is used when accepting.
  invite(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "invited");
  chat.accept();
  assert.deepEqual(transport.frames(), [{ kind: "accept", epoch: EPOCH_B }]);
  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "invited");
  ready(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "active");
  unsubscribe();
});

test("requires explicit acceptance and a matching ready epoch before activation", () => {
  const { chat, transport } = setup();

  invite(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "invited");

  // Sending and ready before explicit acceptance have no effect.
  chat.send("before-ready");
  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "invited");
  assert.deepEqual(transport.sent, []);
  assert.deepEqual(chat.getSnapshot().messages, []);

  chat.accept();
  assert.deepEqual(transport.frames(), [{ kind: "accept", epoch: EPOCH_A }]);
  assert.equal(chat.getSnapshot().state, "invited");

  // Ready with the wrong epoch/token or an invalid token is ignored.
  ready(chat, EPOCH_MISMATCH);
  ready(chat, "short");
  assert.equal(chat.getSnapshot().state, "invited");
  chat.send("still-waiting");
  assert.equal(transport.sent.length, 1);

  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "active");
  chat.send("after-ready");
  assert.deepEqual(transport.frames(), [
    { kind: "accept", epoch: EPOCH_A },
    { kind: "text", epoch: EPOCH_A, seq: 1, text: "after-ready" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "after-ready" }]);
});

test("accept double click sends one accept and a failed accept can be retried", () => {
  const { chat, transport } = setup();

  invite(chat, EPOCH_A);
  transport.failSends = 1;
  chat.accept();
  assert.equal(chat.getSnapshot().state, "invited");
  assert.deepEqual(transport.sent, []);

  // Retry succeeds, and repeated clicks do not send another accept.
  chat.accept();
  chat.accept();
  assert.deepEqual(transport.frames(), [{ kind: "accept", epoch: EPOCH_A }]);

  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "active");
  chat.accept();
  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "active");
  assert.equal(transport.frames().length, 1);
});

test("normalizes text and enforces 1024-byte UTF-8 limits in both directions", () => {
  const { chat, transport } = setup();
  activate(chat);

  chat.send("   ");
  chat.send("\n\t");
  assert.equal(transport.sent.length, 1);

  chat.send("  hello  ");
  assert.deepEqual(transport.frames(), [
    { kind: "accept", epoch: EPOCH_A },
    { kind: "text", epoch: EPOCH_A, seq: 1, text: "hello" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "hello" }]);

  const accepted = [
    "a".repeat(1024),
    "é".repeat(512),
    "😀".repeat(256),
    "a".repeat(1020) + "😀",
  ];
  for (const text of accepted) chat.send(text);
  assert.equal(transport.frames().length, 2 + accepted.length);

  const rejected = [
    "a".repeat(1025),
    "é".repeat(513),
    "😀".repeat(257),
    "a".repeat(1021) + "😀",
  ];
  for (const text of rejected) chat.send(text);
  assert.equal(transport.frames().length, 2 + accepted.length);
  assert.deepEqual(
    chat.getSnapshot().messages.map((message) => message.text),
    ["hello", ...accepted],
  );

  remoteText(chat, EPOCH_A, 1, "  remote 😀  ");
  let messages = chat.getSnapshot().messages;
  assert.deepEqual(messages[messages.length - 1], { local: false, text: "remote 😀" });

  const countAfterRemote = messages.length;
  remoteText(chat, EPOCH_A, 2, "x".repeat(1025));
  remoteText(chat, EPOCH_A, 2, "   ");
  remoteText(chat, EPOCH_A, 2, "");
  assert.equal(chat.getSnapshot().messages.length, countAfterRemote);

  // Invalid text does not consume sequence 2, so a valid retry is accepted.
  remoteText(chat, EPOCH_A, 2, "x".repeat(1024));
  messages = chat.getSnapshot().messages;
  assert.equal(messages.length, countAfterRemote + 1);
  assert.deepEqual(messages[messages.length - 1], { local: false, text: "x".repeat(1024) });

  remoteText(chat, EPOCH_A, 3, "a".repeat(1020) + "😀");
  remoteText(chat, EPOCH_A, 4, "a".repeat(1021) + "😀");
  assert.equal(chat.getSnapshot().messages.length, countAfterRemote + 2);
  messages = chat.getSnapshot().messages;
  assert.deepEqual(messages[messages.length - 1], {
    local: false,
    text: "a".repeat(1020) + "😀",
  });
});

test("deduplicates replayed and out-of-order remote text sequences", () => {
  const { chat, transport } = setup();
  activate(chat);

  remoteText(chat, EPOCH_A, 0, "zero");
  remoteText(chat, EPOCH_A, -1, "negative");
  remoteText(chat, EPOCH_A, 1.5, "fractional");
  remoteText(chat, EPOCH_A, 2, "too-early");
  assert.deepEqual(chat.getSnapshot().messages, []);

  remoteText(chat, EPOCH_A, 1, "one");
  remoteText(chat, EPOCH_A, 1, "one again");
  assert.deepEqual(chat.getSnapshot().messages, [{ local: false, text: "one" }]);

  remoteText(chat, EPOCH_A, 2, "two");
  remoteText(chat, EPOCH_A, 2, "two replay");
  remoteText(chat, EPOCH_A, 1, "old one");
  remoteText(chat, EPOCH_A, 99, "   ");
  remoteText(chat, EPOCH_A, 3, "three");

  assert.deepEqual(chat.getSnapshot().messages, [
    { local: false, text: "one" },
    { local: false, text: "two" },
    { local: false, text: "three" },
  ]);
  assert.equal(transport.sent.length, 1);
});

test("remote close resets the matching session and ignores mismatched epochs", () => {
  const { chat } = setup();
  activate(chat);
  chat.send("local");
  remoteText(chat, EPOCH_A, 1, "remote");
  assert.equal(chat.getSnapshot().messages.length, 2);

  remoteClose(chat, EPOCH_MISMATCH);
  assert.equal(chat.getSnapshot().state, "active");
  assert.equal(chat.getSnapshot().messages.length, 2);

  remoteClose(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  // Frames that arrive after close are ignored.
  ready(chat, EPOCH_A);
  remoteText(chat, EPOCH_A, 2, "late");
  remoteClose(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  // Close during an invitation also clears it.
  invite(chat, EPOCH_B);
  remoteClose(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "invited");
  remoteClose(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "idle");
});

test("ignores delayed ready, text, and close frames from a prior epoch", () => {
  const { chat, transport } = setup();
  activate(chat, EPOCH_A);
  chat.send("a local");
  remoteText(chat, EPOCH_A, 1, "a remote");

  // A new invitation replaces the active session and clears history.
  invite(chat, EPOCH_B);
  assert.deepEqual(chat.getSnapshot(), { state: "invited", messages: [] });
  chat.accept();
  assert.deepEqual(transport.frames().slice(-1), [{ kind: "accept", epoch: EPOCH_B }]);

  // Delayed frames from epoch A cannot activate, append to, or close epoch B.
  ready(chat, EPOCH_A);
  remoteText(chat, EPOCH_A, 1, "stale text");
  remoteClose(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "invited");
  assert.deepEqual(chat.getSnapshot().messages, []);

  ready(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "active");

  // Stale epoch A text with sequence 1 must not consume epoch B's sequence 1.
  remoteText(chat, EPOCH_A, 1, "stale");
  remoteText(chat, EPOCH_A, 2, "stale two");
  remoteClose(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "active");
  assert.deepEqual(chat.getSnapshot().messages, []);

  remoteText(chat, EPOCH_B, 1, "fresh");
  assert.deepEqual(chat.getSnapshot().messages, [{ local: false, text: "fresh" }]);

  // A duplicate invite for the current active epoch does not restart chat.
  invite(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "active");
  assert.deepEqual(chat.getSnapshot().messages, [{ local: false, text: "fresh" }]);
});

test("revocation resets local state without sending and blocks frames until allowed again", () => {
  const { chat, transport } = setup();
  activate(chat);
  chat.send("before revoke");
  const sentBeforeRevoke = transport.sent.length;

  transport.isAllowed = false;
  chat.send("revoked");
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(transport.sent.length, sentBeforeRevoke);

  invite(chat, EPOCH_B);
  ready(chat, EPOCH_B);
  remoteText(chat, EPOCH_B, 1, "blocked");
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  transport.isAllowed = true;
  invite(chat, EPOCH_B);
  chat.accept();
  ready(chat, EPOCH_B);
  remoteText(chat, EPOCH_B, 1, "visible");
  assert.deepEqual(chat.getSnapshot().messages, [{ local: false, text: "visible" }]);

  // Closing while revoked clears state without sending a close frame.
  const sentBeforeClose = transport.sent.length;
  transport.isAllowed = false;
  chat.close();
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(transport.sent.length, sentBeforeClose);

  // Accepting while revoked resets the invitation without sending.
  transport.isAllowed = true;
  invite(chat, EPOCH_A);
  const sentBeforeAccept = transport.sent.length;
  transport.isAllowed = false;
  chat.accept();
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(transport.sent.length, sentBeforeAccept);
});

test("reset clears history and sequences for a new session and notifies subscribers", () => {
  const { chat, transport } = setup();
  const snapshots: LiveChatSnapshot[] = [];
  const unsubscribe = chat.subscribe(() => {
    snapshots.push(chat.getSnapshot());
  });

  activate(chat, EPOCH_A);
  chat.send("old local");
  remoteText(chat, EPOCH_A, 1, "old remote");
  const beforeReset = snapshots.length;
  assert.equal(snapshots[beforeReset - 1].messages.length, 2);

  chat.reset();
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(snapshots.length, beforeReset + 1);
  assert.deepEqual(snapshots[snapshots.length - 1], { state: "idle", messages: [] });

  // Resetting an already idle state does not notify again.
  chat.reset();
  assert.equal(snapshots.length, beforeReset + 1);

  ready(chat, EPOCH_A);
  remoteText(chat, EPOCH_A, 2, "late");
  remoteClose(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  // A fresh session starts clean and restarts its local sequence at 1.
  activate(chat, EPOCH_B);
  chat.send("new local");
  remoteText(chat, EPOCH_B, 1, "new remote");
  assert.deepEqual(chat.getSnapshot(), {
    state: "active",
    messages: [
      { local: true, text: "new local" },
      { local: false, text: "new remote" },
    ],
  });
  const frames = transport.frames();
  assert.deepEqual(frames[frames.length - 2], { kind: "accept", epoch: EPOCH_B });
  assert.deepEqual(frames[frames.length - 1], {
    kind: "text",
    epoch: EPOCH_B,
    seq: 1,
    text: "new local",
  });

  const notified = snapshots.length;
  unsubscribe();
  chat.close();
  assert.equal(snapshots.length, notified);
  assert.equal(chat.getSnapshot().state, "idle");
});

test("failed local frame retries do not consume sequence numbers or duplicate messages", () => {
  const { chat, transport } = setup();
  activate(chat);

  transport.failSends = 1;
  chat.send("retry me");
  assert.deepEqual(transport.frames(), [{ kind: "accept", epoch: EPOCH_A }]);
  assert.deepEqual(chat.getSnapshot().messages, []);

  chat.send("retry me");
  assert.deepEqual(transport.frames(), [
    { kind: "accept", epoch: EPOCH_A },
    { kind: "text", epoch: EPOCH_A, seq: 1, text: "retry me" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "retry me" }]);

  chat.send("second");
  assert.deepEqual(transport.frames().slice(-1), [
    { kind: "text", epoch: EPOCH_A, seq: 2, text: "second" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [
    { local: true, text: "retry me" },
    { local: true, text: "second" },
  ]);

  transport.failSends = 1;
  chat.send("will fail");
  assert.equal(chat.getSnapshot().messages.length, 2);
  chat.send("will succeed");
  assert.deepEqual(transport.frames().slice(-1), [
    { kind: "text", epoch: EPOCH_A, seq: 3, text: "will succeed" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [
    { local: true, text: "retry me" },
    { local: true, text: "second" },
    { local: true, text: "will succeed" },
  ]);
});

test("caps mixed incoming and outgoing history to the latest 100 with immutable snapshots", () => {
  const { chat, transport } = setup();
  const seen: LiveChatSnapshot[] = [];
  const unsubscribe = chat.subscribe(() => {
    seen.push(chat.getSnapshot());
  });

  const initial = chat.getSnapshot();
  activate(chat);

  for (let i = 1; i <= 55; i++) chat.send(`local-${i}`);
  const beforeRemote = chat.getSnapshot();
  assert.equal(beforeRemote.messages.length, 55);

  for (let i = 1; i <= 60; i++) remoteText(chat, EPOCH_A, i, `remote-${i}`);
  const capped = chat.getSnapshot();
  assert.equal(capped.state, "active");
  assert.equal(capped.messages.length, 100);

  const expected: { local: boolean; text: string }[] = [];
  for (let i = 16; i <= 55; i++) expected.push({ local: true, text: `local-${i}` });
  for (let i = 1; i <= 60; i++) expected.push({ local: false, text: `remote-${i}` });
  assert.deepEqual(capped.messages, expected);

  // Snapshots and their message arrays/entries are frozen, and older snapshots never change.
  assert.equal(Object.isFrozen(capped), true);
  assert.equal(Object.isFrozen(capped.messages), true);
  assert.equal(Object.isFrozen(capped.messages[0]), true);
  assert.equal(Object.isFrozen(capped.messages[capped.messages.length - 1]), true);
  assert.deepEqual(initial, { state: "idle", messages: [] });
  assert.equal(beforeRemote.messages.length, 55);
  assert.deepEqual(beforeRemote.messages[0], { local: true, text: "local-1" });
  assert.deepEqual(beforeRemote.messages[54], { local: true, text: "local-55" });
  assert.notEqual(capped.messages, beforeRemote.messages);
  const historical = seen.find((snapshot) => snapshot.messages.length === 55);
  assert.ok(historical);
  assert.deepEqual(historical.messages[54], { local: true, text: "local-55" });

  // Outgoing messages share the same 100-message cap and evict the oldest entry.
  chat.send("local-last");
  const afterSend = chat.getSnapshot();
  assert.equal(afterSend.messages.length, 100);
  assert.deepEqual(afterSend.messages[0], { local: true, text: "local-17" });
  assert.deepEqual(afterSend.messages[99], { local: true, text: "local-last" });
  assert.deepEqual(transport.frames().slice(-1), [
    { kind: "text", epoch: EPOCH_A, seq: 56, text: "local-last" },
  ]);
  assert.deepEqual(capped.messages[0], { local: true, text: "local-16" });
  assert.equal(capped.messages.length, 100);
  unsubscribe();
});

test("keeps duplicate suppression after messages are evicted from the capped history", () => {
  const { chat } = setup();
  activate(chat);

  for (let i = 1; i <= 105; i++) remoteText(chat, EPOCH_A, i, `remote-${i}`);
  assert.equal(chat.getSnapshot().messages.length, 100);
  assert.deepEqual(chat.getSnapshot().messages[0], { local: false, text: "remote-6" });
  assert.deepEqual(chat.getSnapshot().messages[99], { local: false, text: "remote-105" });

  // Replays of already-accepted sequences remain ignored even after eviction.
  remoteText(chat, EPOCH_A, 1, "replayed one");
  remoteText(chat, EPOCH_A, 5, "replayed five");
  remoteText(chat, EPOCH_A, 50, "replayed fifty");
  remoteText(chat, EPOCH_A, 105, "replayed last");
  assert.equal(chat.getSnapshot().messages.length, 100);
  assert.deepEqual(chat.getSnapshot().messages[0], { local: false, text: "remote-6" });
  assert.deepEqual(chat.getSnapshot().messages[99], { local: false, text: "remote-105" });
  assert.equal(
    chat.getSnapshot().messages.some((message) => message.text.startsWith("replayed")),
    false,
  );

  // The next fresh sequence is still accepted and evicts the oldest retained message.
  remoteText(chat, EPOCH_A, 106, "remote-106");
  assert.equal(chat.getSnapshot().messages.length, 100);
  assert.deepEqual(chat.getSnapshot().messages[0], { local: false, text: "remote-7" });
  assert.deepEqual(chat.getSnapshot().messages[99], { local: false, text: "remote-106" });
});

test("replayed invitations for a closed epoch cannot reopen or replace a newer epoch", () => {
  const { chat, transport } = setup();

  activate(chat, EPOCH_A);
  chat.send("a");
  remoteClose(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  // Replaying the closed epoch after remote close cannot reopen an invitation.
  invite(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  chat.accept();
  ready(chat, EPOCH_A);
  remoteText(chat, EPOCH_A, 1, "late");
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  // A genuine new epoch works after the close.
  activate(chat, EPOCH_B);
  chat.send("b");
  remoteText(chat, EPOCH_B, 1, "remote b");
  const activeB = chat.getSnapshot();
  assert.deepEqual(activeB, {
    state: "active",
    messages: [
      { local: true, text: "b" },
      { local: false, text: "remote b" },
    ],
  });

  // Replaying the older closed epoch must not replace the newer active epoch.
  invite(chat, EPOCH_A);
  assert.deepEqual(chat.getSnapshot(), activeB);
  assert.equal(chat.getSnapshot().state, "active");
  chat.send("b2");
  assert.deepEqual(transport.frames().slice(-1), [
    { kind: "text", epoch: EPOCH_B, seq: 2, text: "b2" },
  ]);

  // Locally closing epoch B also makes replays of B unable to reopen it.
  chat.close();
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  const sentAfterClose = transport.sent.length;
  invite(chat, EPOCH_B);
  invite(chat, EPOCH_A);
  chat.accept();
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(transport.sent.length, sentAfterClose);

  // Another legitimate new epoch can still be invited, accepted, and activated.
  activate(chat, EPOCH_C);
  chat.send("c");
  remoteText(chat, EPOCH_C, 1, "remote c");
  assert.deepEqual(chat.getSnapshot(), {
    state: "active",
    messages: [
      { local: true, text: "c" },
      { local: false, text: "remote c" },
    ],
  });

  // Replays of either previously closed epoch cannot replace epoch C.
  invite(chat, EPOCH_A);
  invite(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "active");
  chat.send("c2");
  assert.deepEqual(transport.frames().slice(-1), [
    { kind: "text", epoch: EPOCH_C, seq: 2, text: "c2" },
  ]);
  assert.deepEqual(
    chat.getSnapshot().messages.map((message) => message.text),
    ["c", "remote c", "c2"],
  );
});

test("accept and send return false unless the transport actually accepts the frame", () => {
  const { chat, transport } = setup();

  // No invitation, no send.
  assert.equal(chat.accept(), false);
  assert.equal(chat.send("idle"), false);

  invite(chat, EPOCH_A);
  assert.equal(chat.send("still invited"), false);
  transport.failSends = 1;
  assert.equal(chat.accept(), false);
  assert.equal(chat.accept(), true);
  assert.equal(chat.accept(), false);
  assert.equal(chat.send("still invited"), false);

  ready(chat, EPOCH_A);
  assert.equal(chat.send("   "), false);
  assert.equal(chat.send(""), false);
  assert.equal(chat.send("a".repeat(1025)), false);
  assert.equal(chat.send("😀".repeat(257)), false);
  assert.equal(chat.send("ok"), true);

  transport.failSends = 1;
  assert.equal(chat.send("rejected"), false);
  assert.equal(chat.send("accepted"), true);
  assert.deepEqual(chat.getSnapshot().messages, [
    { local: true, text: "ok" },
    { local: true, text: "accepted" },
  ]);
  assert.deepEqual(transport.frames().map((frame) => frame.text), [
    undefined,
    "ok",
    "accepted",
  ]);

  // Revocation rejects and resets.
  transport.isAllowed = false;
  assert.equal(chat.send("revoked"), false);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.equal(chat.accept(), false);
});

test("reset during send does not append a stale message or consume the next sequence", () => {
  const sent: string[] = [];
  let chat: LiveChatState;
  let reenter = false;
  const transport: LiveChatTransport = {
    allowed: () => true,
    send(frame: string): boolean {
      sent.push(frame);
      if (reenter) {
        reenter = false;
        chat.reset();
      }
      return true;
    },
  };
  chat = new LiveChatState(transport);

  activate(chat, EPOCH_A);
  reenter = true;
  assert.equal(chat.send("stale"), true);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });
  assert.deepEqual(JSON.parse(sent[sent.length - 1]), {
    kind: "text",
    epoch: EPOCH_A,
    seq: 1,
    text: "stale",
  });

  // After reset, a fresh session starts at sequence 1 with no stale entry.
  activate(chat, EPOCH_B);
  assert.equal(chat.send("fresh"), true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "fresh" }]);
  assert.deepEqual(JSON.parse(sent[sent.length - 1]), {
    kind: "text",
    epoch: EPOCH_B,
    seq: 1,
    text: "fresh",
  });
});

test("epoch replacement during send never appends the old message to the new epoch", () => {
  const sent: string[] = [];
  let chat: LiveChatState;
  let replacement: string | null = null;
  const transport: LiveChatTransport = {
    allowed: () => true,
    send(frame: string): boolean {
      sent.push(frame);
      if (replacement !== null) {
        const epoch = replacement;
        replacement = null;
        chat.receive(JSON.stringify({ kind: "invite", epoch }));
      }
      return true;
    },
  };
  chat = new LiveChatState(transport);

  activate(chat, EPOCH_A);
  chat.send("local a");
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "local a" }]);

  replacement = EPOCH_B;
  assert.equal(chat.send("stale for a"), true);
  assert.deepEqual(chat.getSnapshot(), { state: "invited", messages: [] });

  // The replacement invitation is still unaccepted; its own send starts at 1.
  assert.equal(chat.accept(), true);
  ready(chat, EPOCH_B);
  assert.equal(chat.send("local b"), true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "local b" }]);
  assert.deepEqual(JSON.parse(sent[sent.length - 1]), {
    kind: "text",
    epoch: EPOCH_B,
    seq: 1,
    text: "local b",
  });
});

test("reset or replacement during accept never marks the new invitation accepted", () => {
  const sent: string[] = [];
  let chat: LiveChatState;
  let onAcceptSend: (() => void) | null = null;
  const transport: LiveChatTransport = {
    allowed: () => true,
    send(frame: string): boolean {
      sent.push(frame);
      if (onAcceptSend !== null) {
        const action = onAcceptSend;
        onAcceptSend = null;
        action();
      }
      return true;
    },
  };
  chat = new LiveChatState(transport);

  // Reset during accept leaves no accepted flag behind.
  invite(chat, EPOCH_A);
  onAcceptSend = () => chat.reset();
  assert.equal(chat.accept(), true);
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  invite(chat, EPOCH_A);
  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "invited");
  assert.equal(chat.accept(), true);
  ready(chat, EPOCH_A);
  assert.equal(chat.getSnapshot().state, "active");
  chat.close();

  // Replacement during accept: ready for the replacement must wait for its own accept.
  invite(chat, EPOCH_B);
  onAcceptSend = () => invite(chat, EPOCH_C);
  assert.equal(chat.accept(), true);
  assert.equal(chat.getSnapshot().state, "invited");
  assert.deepEqual(JSON.parse(sent[sent.length - 1]), { kind: "accept", epoch: EPOCH_B });

  ready(chat, EPOCH_C);
  assert.equal(chat.getSnapshot().state, "invited");
  ready(chat, EPOCH_B);
  assert.equal(chat.getSnapshot().state, "invited");

  assert.equal(chat.accept(), true);
  assert.deepEqual(JSON.parse(sent[sent.length - 1]), { kind: "accept", epoch: EPOCH_C });
  ready(chat, EPOCH_C);
  assert.equal(chat.getSnapshot().state, "active");
});

class DeferredTransport implements LiveChatTransport {
  isAllowed = true;
  readonly sent: string[] = [];
  readonly confirmations: Array<{
    frame: string;
    resolve: (ok: boolean) => void;
    reject: (err: unknown) => void;
  }> = [];

  allowed(): boolean {
    return this.isAllowed;
  }

  send(frame: string): boolean {
    if (!this.isAllowed) return false;
    this.sent.push(frame);
    return true;
  }

  sendConfirmed(frame: string): Promise<boolean> {
    if (!this.isAllowed) return Promise.resolve(false);
    this.sent.push(frame);
    return new Promise<boolean>((resolve, reject) => {
      this.confirmations.push({ frame, resolve, reject });
    });
  }
}

function activateDeferred(epoch = EPOCH_A): { chat: LiveChatState; transport: DeferredTransport } {
  const transport = new DeferredTransport();
  const chat = new LiveChatState(transport);
  invite(chat, epoch);
  chat.accept();
  ready(chat, epoch);
  return { chat, transport };
}

test("sendConfirmed waits for the exact frame acknowledgement before updating history and sequence", async () => {
  const { chat, transport } = activateDeferred();

  const pending = chat.sendConfirmed("  hello  ");
  assert.equal(transport.confirmations.length, 1);
  assert.deepEqual(JSON.parse(transport.confirmations[0].frame), {
    kind: "text",
    epoch: EPOCH_A,
    seq: 1,
    text: "hello",
  });
  assert.deepEqual(chat.getSnapshot().messages, []);

  transport.confirmations[0].resolve(true);
  assert.equal(await pending, true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "hello" }]);

  const next = chat.sendConfirmed("next");
  assert.deepEqual(JSON.parse(transport.confirmations[1].frame), {
    kind: "text",
    epoch: EPOCH_A,
    seq: 2,
    text: "next",
  });
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "hello" }]);
  transport.confirmations[1].resolve(true);
  assert.equal(await next, true);
  assert.deepEqual(chat.getSnapshot().messages, [
    { local: true, text: "hello" },
    { local: true, text: "next" },
  ]);
});

test("sendConfirmed does not append or consume a sequence when the command is rejected or fails", async () => {
  const { chat, transport } = activateDeferred();

  const rejected = chat.sendConfirmed("first");
  transport.confirmations[0].resolve(false);
  assert.equal(await rejected, false);
  assert.deepEqual(chat.getSnapshot().messages, []);

  const thrown = chat.sendConfirmed("first");
  transport.confirmations[1].reject(new Error("ack failed"));
  assert.equal(await thrown, false);
  assert.deepEqual(chat.getSnapshot().messages, []);

  // The lock is released after a failure, so a retry reuses sequence 1.
  const retry = chat.sendConfirmed("first");
  assert.deepEqual(JSON.parse(transport.confirmations[2].frame), {
    kind: "text",
    epoch: EPOCH_A,
    seq: 1,
    text: "first",
  });
  transport.confirmations[2].resolve(true);
  assert.equal(await retry, true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "first" }]);
});

test("sendConfirmed rejects duplicate concurrent clicks while a send is in flight", async () => {
  const { chat, transport } = activateDeferred();

  const first = chat.sendConfirmed("only once");
  const duplicate = chat.sendConfirmed("only once");
  const concurrentSync = chat.send("also blocked");
  assert.equal(concurrentSync, false);
  assert.equal(await duplicate, false);
  assert.equal(transport.confirmations.length, 1);
  // Only the accept frame plus the single in-flight text frame were sent.
  assert.equal(transport.sent.length, 2);
  assert.deepEqual(chat.getSnapshot().messages, []);

  transport.confirmations[0].resolve(true);
  assert.equal(await first, true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "only once" }]);

  const third = chat.sendConfirmed("second");
  assert.deepEqual(JSON.parse(transport.confirmations[1].frame), {
    kind: "text",
    epoch: EPOCH_A,
    seq: 2,
    text: "second",
  });
  transport.confirmations[1].resolve(true);
  assert.equal(await third, true);
  assert.deepEqual(chat.getSnapshot().messages, [
    { local: true, text: "only once" },
    { local: true, text: "second" },
  ]);
});

test("late sendConfirmed completion after reset or replacement never appends and does not leak the lock", async () => {
  const { chat, transport } = activateDeferred(EPOCH_A);

  const stale = chat.sendConfirmed("stale a");
  chat.reset();
  assert.deepEqual(chat.getSnapshot(), { state: "idle", messages: [] });

  // Reset released the lock; the same epoch can be invited again and send while the old ack pends.
  invite(chat, EPOCH_A);
  chat.accept();
  ready(chat, EPOCH_A);
  const fresh = chat.sendConfirmed("fresh");
  assert.equal(transport.confirmations.length, 2);
  assert.deepEqual(JSON.parse(transport.confirmations[1].frame), {
    kind: "text",
    epoch: EPOCH_A,
    seq: 1,
    text: "fresh",
  });

  transport.confirmations[0].resolve(true);
  assert.equal(await stale, false);
  assert.deepEqual(chat.getSnapshot().messages, []);

  // The old completion did not release the new send's lock; the fresh ack still commits.
  const blocked = chat.sendConfirmed("blocked");
  assert.equal(await blocked, false);
  transport.confirmations[1].resolve(true);
  assert.equal(await fresh, true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "fresh" }]);

  // A new invitation replacing the active session invalidates its in-flight send.
  const replaced = chat.sendConfirmed("for a");
  invite(chat, EPOCH_B);
  transport.confirmations[2].resolve(true);
  assert.equal(await replaced, false);
  assert.deepEqual(chat.getSnapshot(), { state: "invited", messages: [] });
  assert.equal(chat.accept(), true);
  ready(chat, EPOCH_B);
  const freshB = chat.sendConfirmed("b");
  assert.deepEqual(JSON.parse(transport.confirmations[3].frame), {
    kind: "text",
    epoch: EPOCH_B,
    seq: 1,
    text: "b",
  });
  transport.confirmations[3].resolve(true);
  assert.equal(await freshB, true);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "b" }]);
});

test("sendConfirmed falls back to the synchronous send when the transport has no confirmation API", async () => {
  const { chat, transport } = setup();
  activate(chat);

  assert.equal(await chat.sendConfirmed("  fallback  "), true);
  assert.deepEqual(transport.frames(), [
    { kind: "accept", epoch: EPOCH_A },
    { kind: "text", epoch: EPOCH_A, seq: 1, text: "fallback" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "fallback" }]);

  transport.failSends = 1;
  assert.equal(await chat.sendConfirmed("again"), false);
  assert.deepEqual(chat.getSnapshot().messages, [{ local: true, text: "fallback" }]);

  assert.equal(await chat.sendConfirmed("  again  "), true);
  assert.deepEqual(transport.frames().slice(-1), [
    { kind: "text", epoch: EPOCH_A, seq: 2, text: "again" },
  ]);
  assert.deepEqual(chat.getSnapshot().messages, [
    { local: true, text: "fallback" },
    { local: true, text: "again" },
  ]);
});
