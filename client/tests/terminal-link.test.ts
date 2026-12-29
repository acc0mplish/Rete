import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalLifecycle } from "../src/lib/terminal-lifecycle.ts";
import { openTerminalFixtureLink, TERMINAL_FIXTURE_SYMBOL } from "../src/lib/terminal-link.ts";

const binding = { assigneeId: "account-a", organizationId: "org-a", targetId: "target-a", approvalGeneration: 1 };

test("fixture link binds the real window and exact ownership and roundtrips only the fixed symbol", { timeout: 2000 }, async (t) => {
  const lifecycle = createTerminalLifecycle(binding);
  const window = lifecycle.start("window-a");
  assert.ok(window);
  assert.equal(openTerminalFixtureLink(lifecycle, { ...window }, binding), null);
  for (const patch of [
    { assigneeId: "account-b" }, { organizationId: "org-b" },
    { targetId: "target-b" }, { approvalGeneration: 2 },
  ]) {
    assert.equal(openTerminalFixtureLink(lifecycle, window, { ...binding, ...patch }), null);
  }

  const link = openTerminalFixtureLink(lifecycle, window, binding);
  assert.ok(link);
  t.after(() => link.close());
  const before = lifecycle.getSnapshot();
  for (const invalid of ["private fixture payload", "", [TERMINAL_FIXTURE_SYMBOL], Symbol("fixture")]) {
    assert.equal(await link.send(invalid), null);
  }
  const receipt = link.send(TERMINAL_FIXTURE_SYMBOL);
  assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), null);
  assert.equal(await receipt, TERMINAL_FIXTURE_SYMBOL);
  assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), TERMINAL_FIXTURE_SYMBOL);
  assert.equal(lifecycle.getSnapshot(), before);
  assert.equal(lifecycle.terminate(window), true);
  assert.deepEqual(lifecycle.getSnapshot().summaries, [
    { kind: "approved", revision: 1, binding },
    { kind: "started", revision: 1, binding, windowId: window.id, epoch: window.epoch, resumed: false },
    { kind: "ended", revision: 1, binding, reason: "terminated" },
  ]);
});

for (const transition of ["revoke", "expire", "hostEnd"] as const) {
  test(`${transition} drops queued fixture input and prevents reopening`, { timeout: 2000 }, async (t) => {
    const lifecycle = createTerminalLifecycle(binding);
    const window = lifecycle.start("window-a");
    assert.ok(window);
    const link = openTerminalFixtureLink(lifecycle, window, binding);
    assert.ok(link);
    t.after(() => link.close());
    assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), TERMINAL_FIXTURE_SYMBOL);
    const queued = link.send(TERMINAL_FIXTURE_SYMBOL);
    assert.equal(lifecycle[transition](), true);
    assert.equal(await queued, null);
    assert.equal(await link.send(TERMINAL_FIXTURE_SYMBOL), null);
    assert.equal(openTerminalFixtureLink(lifecycle, window, binding), null);
  });
}
