import assert from "node:assert/strict";
import { test } from "node:test";
import { PeripheralConsent, type PeripheralMediaResult } from "../src/lib/peripheral-consent.ts";
import { PeripheralOccupancy, type OccupancyLease } from "../src/lib/peripheral-occupancy.ts";

const device = { id: "mic", kind: "microphone", synthetic: true, driver: "ready", policy: "allow" } as const;

function controller(pool: PeripheralOccupancy) {
  const consent = new PeripheralConsent(pool);
  assert.ok(consent.register(device));
  assert.ok(consent.approve(device.id));
  return consent;
}

function media(result: PeripheralMediaResult) {
  if (!result.allowed) throw new Error(result.reason);
  return result.lease;
}

for (const action of ["remove", "revoke"] as const) {
  test(action + " never releases another controller's token, including after expiry", () => {
    for (const stale of [false, true]) {
      let now = 1;
      const pool = new PeripheralOccupancy(() => now);
      const a = controller(pool), b = controller(pool);
      if (stale) media(b.acquire("mic", "same", { expiresAt: 2 }));
      now = 2;
      const live = media(a.replace(media(a.acquire("mic", "same"))));
      assert.equal(b.gate(live).allowed, false);
      assert.equal(b.replace(live).allowed, false);
      assert.equal(b[action]("mic"), true);
      assert.equal(pool.holder("mic"), live);
      assert.equal(media(a.gate(live)), live);
      assert.equal(a[action]("mic"), true);
      assert.equal(pool.holder("mic"), undefined);
    }
  });
}

test("controller release and session cleanup cannot borrow a matching owner id", () => {
  const pool = new PeripheralOccupancy();
  const a = controller(pool), b = controller(pool);
  const live = media(a.acquire("mic", "same"));
  assert.equal(b.snapshot("same")[0]?.occupancy, "other");
  assert.equal(b.release("mic", "same"), false);
  assert.equal(b.releaseOwner("same"), 0);
  assert.equal(pool.holder("mic"), live);
});

test("expiry getter cannot overwrite an intervening acquisition", () => {
  const pool = new PeripheralOccupancy(() => 1);
  let reads = 0;
  const result = pool.acquire("mic", "outer", {
    get expiresAt() {
      reads++;
      assert.ok(pool.acquire("mic", "inner").ok);
      return 10;
    },
  });
  assert.equal(reads, 1);
  assert.deepEqual(result, { ok: false, reason: "in-use" });
  assert.equal(pool.holder("mic")?.ownerId, "inner");
});

test("replacement rechecks the live token after reading each getter once", () => {
  for (const field of ["expiresAt", "token", "ownerId", "deviceId"] as const) {
    const pool = new PeripheralOccupancy(() => 1);
    const first = pool.acquire("mic", "same");
    if (!first.ok) throw new Error(first.reason);
    const original = first.lease;
    let reads = 0;
    let renewed: OccupancyLease | undefined;
    const input = { ...original }, options = {};
    Object.defineProperty(field === "expiresAt" ? options : input, field, {
      get() {
        reads++;
        const next = pool.replace(original);
        if (!next.ok) throw new Error(next.reason);
        renewed = next.lease;
        return field === "expiresAt" ? 10 : original[field];
      },
    });
    assert.deepEqual(pool.replace(input, options), { ok: false, reason: "stale" });
    assert.equal(reads, 1);
    assert.equal(pool.holder("mic"), renewed);
  }
});

test("second expiry read cannot claim or replace a device", () => {
  const pool = new PeripheralOccupancy(() => 1);
  let reads = 0;
  const options = { get expiresAt() {
    if (++reads > 1) pool.acquire("mic", "inner");
    return 10;
  } };
  const first = pool.acquire("mic", "outer", options);
  assert.equal(reads, 1);
  if (!first.ok) throw new Error(first.reason);
  assert.equal(pool.holder("mic"), first.lease);
  reads = 0;
  const renewed = pool.replace(first.lease, { get expiresAt() {
    if (++reads > 1) pool.replace(first.lease);
    return 20;
  } });
  assert.equal(reads, 1);
  if (!renewed.ok) throw new Error(renewed.reason);
  assert.equal(pool.holder("mic"), renewed.lease);
});

test("getter revocation takes effect before consent acquisition or renewal", () => {
  for (const renew of [false, true]) {
    const pool = new PeripheralOccupancy(() => 1);
    const a = controller(pool);
    const options = { get expiresAt() { a.revoke("mic"); return 10; } };
    const result = renew ? a.replace(media(a.acquire("mic", "a")), options)
      : a.acquire("mic", "a", options);
    assert.deepEqual(result, { allowed: false, reason: "revoked" });
    assert.equal(pool.holder("mic"), undefined);
  }
});

test("clock revocation invalidates the original grant before occupancy commits", () => {
  for (const tick of [1, 2]) {
    for (const next of ["none", "reapprove", "register", "other"]) {
      let calls = 0;
      let intervene: () => void;
      const pool = new PeripheralOccupancy(() => {
        if (++calls === tick) intervene();
        return 1;
      });
      const a = controller(pool), b = controller(pool);
      let newer: OccupancyLease | undefined;
      intervene = () => {
        assert.ok(a.revoke("mic"));
        if (next === "register") {
          assert.ok(a.remove("mic"));
          assert.ok(a.register(device));
        }
        if (next === "register" || next === "reapprove") assert.ok(a.approve("mic"));
        if (next === "other") newer = media(b.acquire("mic", "same"));
      };
      assert.equal(a.acquire("mic", "same").allowed, false);
      assert.equal(pool.holder("mic"), newer);
      if (newer) assert.equal(media(b.gate(newer)), newer);
      if (next === "reapprove" || next === "register") {
        const fresh = media(a.acquire("mic", "same"));
        assert.equal(pool.holder("mic"), fresh);
      }
    }
  }
});
