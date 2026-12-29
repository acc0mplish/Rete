import assert from "node:assert/strict";
import test from "node:test";
import type { ClipboardAccessState, ClipboardRoute } from "../src/lib/clipboard-access.ts";
import { createClipboardTransfer, type ClipboardItem } from "../src/lib/clipboard-transfer.ts";

const scope = { sessionId: "synthetic", targetId: "target", generation: 1 };
const text: ClipboardRoute = { scope, type: "text", direction: "to-host" };
const file: ClipboardRoute = { scope, type: "file", direction: "to-controller" };
const body = { type: "text", body: "synthetic private text" } as const;
const attachment = { type: "file", body: new File(["synthetic bytes"], "synthetic-name") } as const;
const allow = { text: { "to-host": true }, file: { "to-controller": true } };
const state: ClipboardAccessState = {
  scope, platform: "web", active: true, consent: true, capabilities: allow, policy: allow,
};

function fixture() {
  const sent: ClipboardItem[] = [];
  const audit: unknown[] = [];
  const methods: string[] = [];
  const signals: AbortSignal[] = [];
  const send = (item: ClipboardItem): undefined => {
    sent.push(item);
    return undefined;
  };
  let finish: (() => void) | undefined;
  let fail: (() => void) | undefined;
  const transfer = createClipboardTransfer({
    prepare(_route, method, signal) {
      methods.push(method);
      signals.push(signal);
      return new Promise<typeof send>((resolve, reject) => {
        finish = () => resolve(send);
        fail = () => reject(new Error("synthetic-name and synthetic private text"));
      });
    },
    audit(event) { audit.push(event); },
  });
  transfer.update(state);
  return { transfer, sent, audit, methods, signals, finish: () => finish?.(), fail: () => fail?.() };
}

test("queues without dispatch and consumes explicit confirmation once", async () => {
  const { transfer, sent, audit, methods, finish } = fixture();
  const ticket = transfer.queue(file, attachment);
  assert.ok(ticket);
  assert.deepEqual(methods, []);
  assert.deepEqual(sent, []);
  const result = transfer.confirm(ticket, file);
  assert.equal(await transfer.confirm(ticket, file), "rejected");
  assert.deepEqual(methods, ["download-files"]);
  assert.deepEqual(sent, []);
  finish();
  assert.equal(await result, "sent");
  assert.deepEqual(sent, [attachment]);
  assert.equal(await transfer.confirm(ticket, file), "rejected");
  assert.deepEqual(audit, [{ type: "file", direction: "to-controller", outcome: "sent" }]);
});

test("rejects mismatched session, target, generation, type and direction", async () => {
  const { transfer, methods } = fixture();
  assert.equal(transfer.queue(text, attachment), undefined);
  for (const changed of [
    { ...text, scope: { ...scope, sessionId: "other" } },
    { ...text, scope: { ...scope, targetId: "other" } },
    { ...text, scope: { ...scope, generation: 2 } },
    { ...text, type: "file" }, { ...text, direction: "to-controller" },
  ] satisfies ClipboardRoute[]) {
    const ticket = transfer.queue(text, body);
    assert.ok(ticket);
    assert.equal(await transfer.confirm(ticket, changed), "rejected");
    assert.equal(await transfer.confirm(ticket, text), "rejected");
  }
  assert.deepEqual(methods, []);
});

test("permission and scope changes clear queued and preparing items across regrant", async () => {
  for (const next of [
    { ...state, consent: false },
    { ...state, policy: { text: allow.text } },
    { ...state, capabilities: { file: allow.file } },
    { ...state, scope: { ...scope, generation: 2 } },
    { ...state, scope: { ...scope, sessionId: "replacement" } },
    undefined,
  ]) {
    const { transfer, sent, audit, signals, finish } = fixture();
    const queued = transfer.queue(file, attachment);
    const preparing = transfer.queue(text, body);
    assert.ok(queued && preparing);
    const result = transfer.confirm(preparing, text);
    transfer.update(next);
    assert.equal(signals[0].aborted, true);
    transfer.update(state);
    finish();
    assert.equal(await result, "cancelled");
    assert.equal(await transfer.confirm(queued, file), "rejected");
    assert.equal(await transfer.confirm(preparing, text), "rejected");
    assert.deepEqual(sent, []);
    assert.deepEqual(audit, [
      { type: "file", direction: "to-controller", outcome: "cancelled" },
      { type: "text", direction: "to-host", outcome: "cancelled" },
    ]);
  }
});

test("equivalent updates preserve pending items and adapter errors exclude payload data", async () => {
  const { transfer, signals, audit, fail } = fixture();
  const ticket = transfer.queue(text, body);
  assert.ok(ticket);
  const result = transfer.confirm(ticket, text);
  transfer.update({ ...state, scope: { ...scope } });
  assert.equal(signals[0].aborted, false);
  fail();
  assert.equal(await result, "failed");
  assert.deepEqual(audit, [{ type: "text", direction: "to-host", outcome: "failed" }]);
});

test("explicit cancellation aborts preparation and ignores late completion", async () => {
  const { transfer, signals, audit, sent, finish } = fixture();
  const ticket = transfer.queue(text, body);
  assert.ok(ticket);
  const result = transfer.confirm(ticket, text);
  assert.equal(transfer.cancel(ticket), true);
  assert.equal(transfer.cancel(ticket), false);
  assert.equal(signals[0].aborted, true);
  finish();
  assert.equal(await result, "cancelled");
  assert.deepEqual(sent, []);
  assert.deepEqual(audit, [{ type: "text", direction: "to-host", outcome: "cancelled" }]);
});
