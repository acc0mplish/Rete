import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalProtection } from "../src/lib/local-protection.ts";
import { createProtectionSession } from "../src/lib/protection-session.ts";

test("both modes must confirm on the same binding before delivery", () => {
  const adapter = createLocalProtection();
  const session = createProtectionSession(adapter);
  const other = createProtectionSession();
  assert.equal(session.request(false), undefined);
  assert.equal(session.runSensitiveAction(), false);
  const id = session.request(true)!;
  const otherId = other.request(true)!;
  assert.notEqual(id, otherId);
  const ticket = session.enqueueSensitiveAction(id)!;
  assert.equal(session.signal(id, "screen", "confirmed"), true);
  assert.equal(session.signal(otherId, "input", "confirmed"), false);
  assert.equal(session.enqueueSensitiveAction(otherId), undefined);
  assert.equal(session.runSensitiveAction(), false);
  assert.equal(session.deliverSensitiveAction(id, ticket), false);
  assert.equal(session.getSnapshot().queuedActions, 1);
  assert.equal(adapter.getResources().pressed, false);
  assert.equal(session.signal(id, "input", "confirmed"), true);
  assert.equal(session.deliverSensitiveAction(id, Symbol()), false);
  assert.equal(session.deliverSensitiveAction(id, ticket), true);
  assert.equal(session.deliverSensitiveAction(id, ticket), false);
  assert.equal(session.getSnapshot().queuedActions, 0);
  assert.equal(adapter.getResources().pressed, true);
});

for (const [reason, invalidate] of [
  ["revoked", (s, _id) => s.revoke()],
  ["onsite", (s, _id) => s.releaseOnsite()],
  ["disconnected", (s, _id) => s.end()],
  ["unsupported", (s, id) => s.signal(id, "input", "unsupported")],
  ["denied", (s, id) => s.signal(id, "input", "denied")],
] satisfies [string, (s: ReturnType<typeof createProtectionSession>, id: number) => unknown][]) {
  for (const confirmed of [false, true]) {
    test(`${reason} cancels queued delivery (previously confirmed: ${confirmed})`, async () => {
      const adapter = createLocalProtection();
      const session = createProtectionSession(adapter);
      const id = session.request(true)!;
      session.signal(id, "screen", "confirmed");
      if (confirmed) session.signal(id, "input", "confirmed");
      const ticket = session.enqueueSensitiveAction(id)!;
      const completion = Promise.resolve().then(() => session.deliverSensitiveAction(id, ticket));
      invalidate(session, id);
      assert.equal(await completion, false);
      assert.equal(session.getSnapshot().phase, reason);
      assert.equal(session.getSnapshot().queuedActions, 0);
      assert.equal(session.getSnapshot().cleanup, "pending");
      assert.equal(session.enqueueSensitiveAction(id), undefined);
      assert.equal(session.runSensitiveAction(), false);
      assert.equal(adapter.getResources().pressed, false);
    });
  }
}
