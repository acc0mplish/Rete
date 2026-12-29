import assert from "node:assert/strict";
import { test } from "node:test";
import { createLocalProtection } from "../src/lib/local-protection.ts";

test("simulated pressed and occupied state clear on separate matching release confirmations", () => {
  const adapter = createLocalProtection();
  const id = adapter.request();
  assert.notEqual(id, undefined);
  assert.equal(adapter.simulateSensitiveAction(id!), false);
  assert.equal(adapter.signal(id!, "input", "confirmed"), true);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: true });
  assert.equal(adapter.simulateSensitiveAction(id!), false);
  assert.equal(adapter.signal(id!, "screen", "confirmed"), true);
  assert.equal(adapter.simulateSensitiveAction(id!), true);
  assert.equal(adapter.acknowledgeRelease(id!, "pressed"), false);
  adapter.release(id!);
  assert.equal(adapter.simulateSensitiveAction(id!), false);
  assert.equal(adapter.request(), undefined);
  assert.deepEqual(adapter.getResources(), { pressed: true, occupied: true });
  assert.equal(adapter.acknowledgeRelease(id! + 1, "pressed"), false);
  assert.equal(adapter.acknowledgeRelease(id!), false);
  assert.deepEqual(adapter.getResources(), { pressed: true, occupied: true });
  assert.equal(adapter.acknowledgeRelease(id!, "pressed"), true);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: true });
  assert.equal(adapter.acknowledgeRelease(id!, "pressed"), false);
  assert.equal(adapter.request(), undefined);
  assert.equal(adapter.acknowledgeRelease(id!, "occupied"), true);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: false });
  assert.equal(adapter.acknowledgeRelease(id!, "occupied"), false);
});

test("duplicate responses and signals from retired requests are ignored", () => {
  const adapter = createLocalProtection();
  const old = adapter.request()!;
  adapter.release(old);
  assert.equal(adapter.acknowledgeRelease(old, "occupied"), true);
  assert.equal(adapter.acknowledgeRelease(old, "pressed"), true);
  const id = adapter.request()!;
  assert.notEqual(id, old);
  assert.equal(adapter.signal(old, "input", "confirmed"), false);
  assert.equal(adapter.signal(id, "input", "denied"), true);
  assert.equal(adapter.signal(id, "input", "confirmed"), false);
  assert.deepEqual(adapter.getResources(), { pressed: false, occupied: false });
});
