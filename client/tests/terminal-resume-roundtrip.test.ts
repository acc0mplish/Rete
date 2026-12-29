import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalLifecycle } from "../src/lib/terminal-lifecycle.ts";
import { openTerminalFixtureLink, TERMINAL_FIXTURE_SYMBOL } from "../src/lib/terminal-link.ts";

const original = { assigneeId: "account-a", organizationId: "org-a", targetId: "target-a", approvalGeneration: 1 };

test("disconnect drops queued input and only the explicitly granted resume can roundtrip", { timeout: 2000 }, async (t) => {
  const lifecycle = createTerminalLifecycle(original);
  const window = lifecycle.start("window-a");
  assert.ok(window);
  const link = openTerminalFixtureLink(lifecycle, window, original);
  assert.ok(link);
  t.after(() => link.close());
  assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), TERMINAL_FIXTURE_SYMBOL);
  const queued = link.send(TERMINAL_FIXTURE_SYMBOL);
  assert.equal(lifecycle.disconnect(window), true);
  const denied = lifecycle.requestResume(window.id, original);
  assert.ok(denied.ok);
  assert.equal(openTerminalFixtureLink(lifecycle, window, original), null);
  assert.deepEqual(lifecycle.receiveResume(denied.attemptId, false), { accepted: true, resumed: false });
  const superseded = lifecycle.requestResume(window.id, original);
  const request = lifecycle.requestResume(window.id, original);
  assert.ok(superseded.ok && request.ok);
  assert.deepEqual(lifecycle.receiveResume(superseded.attemptId, true), { accepted: false, reason: "stale" });
  const resume = lifecycle.receiveResume(request.attemptId, true);
  assert.ok(resume.accepted && resume.resumed);
  assert.notEqual(resume.window.epoch, window.epoch);
  assert.equal(await queued, null);
  assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), null);
  assert.equal(openTerminalFixtureLink(lifecycle, window, original), null);
  const resumedLink = openTerminalFixtureLink(lifecycle, resume.window, original);
  assert.ok(resumedLink);
  t.after(() => resumedLink.close());
  assert.equal(await resumedLink.send(TERMINAL_FIXTURE_SYMBOL), TERMINAL_FIXTURE_SYMBOL);
});

test("assignee replacement invalidates queued input and only the distinct current account can resume", { timeout: 2000 }, async (t) => {
  const next = { ...original, assigneeId: "account-b", approvalGeneration: 2 };
  const lifecycle = createTerminalLifecycle(original);
  const window = lifecycle.start("window-a");
  assert.ok(window);
  const link = openTerminalFixtureLink(lifecycle, window, original);
  assert.ok(link);
  t.after(() => link.close());
  const queued = link.send(TERMINAL_FIXTURE_SYMBOL);
  assert.equal(lifecycle.assign(next.assigneeId, next.approvalGeneration), true);
  assert.deepEqual(lifecycle.requestResume(window.id, original), { ok: false, reason: "assigneeMismatch" });
  assert.deepEqual(lifecycle.requestResume(window.id, { ...next, approvalGeneration: 1 }),
    { ok: false, reason: "approvalGenerationMismatch" });
  const request = lifecycle.requestResume(window.id, next);
  assert.ok(request.ok);
  const resume = lifecycle.receiveResume(request.attemptId, true);
  assert.ok(resume.accepted && resume.resumed);
  assert.equal(openTerminalFixtureLink(lifecycle, resume.window, original), null);
  assert.equal(await queued, null);
  assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), null);

  const nextLink = openTerminalFixtureLink(lifecycle, resume.window, next);
  assert.ok(nextLink);
  t.after(() => nextLink.close());
  assert.equal(await nextLink.send(TERMINAL_FIXTURE_SYMBOL), TERMINAL_FIXTURE_SYMBOL);
  assert.equal(lifecycle.terminate(resume.window), true);
  assert.deepEqual(lifecycle.getSnapshot().summaries, [
    { kind: "approved", revision: 1, binding: original },
    { kind: "started", revision: 1, binding: original, windowId: window.id, epoch: window.epoch, resumed: false },
    { kind: "approved", revision: 2, binding: next },
    { kind: "started", revision: 2, binding: next, windowId: resume.window.id, epoch: resume.window.epoch, resumed: true },
    { kind: "ended", revision: 2, binding: next, reason: "terminated" },
  ]);
});
