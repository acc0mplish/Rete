import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PeripheralOccupancy,
  isPeripheralKind,
  type OccupancyAcquireResult,
  type OccupancyLease,
  type OccupancyReplaceResult,
} from "../src/lib/peripheral-occupancy.ts";

function expectLease(result: OccupancyAcquireResult | OccupancyReplaceResult): OccupancyLease {
  if (!result.ok) throw new Error(`Expected lease, got ${result.reason}`);
  return result.lease;
}

function setup(start = 1_000) {
  let now = start;
  const occupancy = new PeripheralOccupancy(() => now);
  return {
    occupancy,
    advance(ms: number) { now += ms; },
    set(value: number) { now = value; },
  };
}

test("only microphone, camera, and peripheral kinds are accepted", () => {
  for (const kind of ["microphone", "camera", "peripheral"]) {
    assert.equal(isPeripheralKind(kind), true);
  }
  for (const kind of ["screen", "USB", "", null, undefined, {}]) {
    assert.equal(isPeripheralKind(kind), false);
  }
});

test("a device admits one owner at a time across sessions", () => {
  const { occupancy } = setup();
  const first = expectLease(occupancy.acquire("mic-1", "session-a"));
  assert.deepEqual(occupancy.acquire("mic-1", "session-b"), { ok: false, reason: "in-use" });
  assert.deepEqual(occupancy.acquire("mic-1", "session-a"), { ok: false, reason: "in-use" });
  assert.equal(occupancy.occupancy("mic-1", "session-a"), "self");
  assert.equal(occupancy.occupancy("mic-1", "session-b"), "other");
  assert.equal(occupancy.holds(first), true);
  const camera = expectLease(occupancy.acquire("cam-1", "session-b"));
  assert.equal(occupancy.holds(camera), true);
  assert.equal(occupancy.holds(first), true);
});

test("release removes only the lease whose owner and token match", () => {
  const { occupancy } = setup();
  const first = expectLease(occupancy.acquire("mic-1", "session-a"));
  assert.equal(occupancy.release({ ...first, ownerId: "session-b" }), false);
  assert.equal(occupancy.release({ ...first, token: Symbol("forged") }), false);
  assert.equal(occupancy.holds(first), true);
  assert.equal(occupancy.release(first), true);
  assert.equal(occupancy.release(first), false);
  const next = expectLease(occupancy.acquire("mic-1", "session-b"));
  assert.equal(occupancy.release(first), false);
  assert.equal(occupancy.holds(next), true);
});

test("session end releases only that owner's occupancy", () => {
  const { occupancy } = setup();
  const micA = expectLease(occupancy.acquire("mic-1", "session-a"));
  const camA = expectLease(occupancy.acquire("cam-1", "session-a"));
  const usbB = expectLease(occupancy.acquire("usb-1", "session-b"));
  assert.equal(occupancy.releaseOwner("session-a"), 2);
  assert.equal(occupancy.holds(micA), false);
  assert.equal(occupancy.holds(camA), false);
  assert.equal(occupancy.holds(usbB), true);
  assert.equal(occupancy.occupancy("usb-1", "session-b"), "self");
  assert.equal(occupancy.occupancy("mic-1", "session-b"), "free");
  assert.equal(occupancy.releaseOwner("session-a"), 0);
  assert.equal(occupancy.releaseOwner(""), 0);
});

test("replacement invalidates only the previous lease token", () => {
  const { occupancy, advance } = setup();
  const original = expectLease(occupancy.acquire("mic-1", "session-a", { expiresAt: 2_000 }));
  const renewed = expectLease(occupancy.replace(original, { expiresAt: 5_000 }));
  assert.notEqual(renewed.token, original.token);
  assert.equal(occupancy.holds(renewed), true);
  assert.equal(occupancy.holds(original), false);
  assert.equal(occupancy.release(original), false);
  const other = expectLease(occupancy.acquire("cam-1", "session-b"));
  assert.deepEqual(occupancy.replace(original), { ok: false, reason: "stale" });
  assert.equal(occupancy.holds(renewed), true);
  assert.equal(occupancy.holds(other), true);
  advance(4_000);
  assert.deepEqual(occupancy.replace(renewed), { ok: false, reason: "stale" });
  assert.equal(occupancy.occupancy("mic-1", "session-b"), "free");
});

test("a stale owner cannot replace another owner's occupancy", () => {
  const { occupancy } = setup();
  const oldLease = expectLease(occupancy.acquire("usb-1", "session-a"));
  assert.equal(occupancy.release(oldLease), true);
  const ownerB = expectLease(occupancy.acquire("usb-1", "session-b"));
  assert.deepEqual(occupancy.replace(oldLease), { ok: false, reason: "in-use" });
  assert.equal(occupancy.holds(ownerB), true);
  assert.equal(occupancy.occupancy("usb-1", "session-a"), "other");
});

test("expiry releases only expired leases and stale timers cannot free a new owner", () => {
  const { occupancy, set } = setup();
  const expired = expectLease(occupancy.acquire("mic-1", "session-a", { expiresAt: 2_000 }));
  const cam = expectLease(occupancy.acquire("cam-1", "session-a", { expiresAt: 3_000 }));
  set(1_999);
  assert.equal(occupancy.holds(expired), true);
  assert.deepEqual(occupancy.acquire("mic-1", "session-b"), { ok: false, reason: "in-use" });
  set(2_000);
  assert.equal(occupancy.holds(expired), false);
  const replacement = expectLease(occupancy.acquire("mic-1", "session-b"));
  assert.equal(occupancy.expire(expired), 0);
  assert.equal(occupancy.holds(replacement), true);
  assert.equal(occupancy.holds(cam), true);
  set(3_000);
  assert.equal(occupancy.expire(), 1);
  assert.equal(occupancy.holds(cam), false);
  assert.equal(occupancy.holds(replacement), true);
  const timed = expectLease(occupancy.acquire("cam-1", "session-a", { expiresAt: 3_001 }));
  assert.equal(occupancy.expire(timed), 0);
  set(3_001);
  assert.equal(occupancy.expire(timed), 1);
  assert.equal(occupancy.expire(timed), 0);
});

test("invalid identifiers, expiry times, and malformed leases are rejected", () => {
  const { occupancy } = setup();
  for (const [device, owner] of [["", "a"], [" ", "a"], ["mic-1", ""], ["mic-1", "  "]] as const) {
    assert.deepEqual(occupancy.acquire(device, owner), { ok: false, reason: "invalid" });
  }
  for (const expiresAt of [1_000, 999, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(occupancy.acquire("mic-1", "a", { expiresAt }), { ok: false, reason: "invalid" });
  }
  assert.equal(occupancy.holder(""), undefined);
  const lease = expectLease(occupancy.acquire("mic-1", "a"));
  assert.equal(occupancy.release(null as unknown as OccupancyLease), false);
  assert.equal(occupancy.release({ ...lease, deviceId: "" }), false);
  assert.equal(occupancy.release({ ...lease, ownerId: " " }), false);
  assert.equal(occupancy.holds({ ...lease, token: "token" as unknown as symbol }), false);
  assert.equal(occupancy.holds(lease), true);
  assert.deepEqual(occupancy.replace(null as unknown as OccupancyLease), { ok: false, reason: "invalid" });
  assert.deepEqual(occupancy.replace(lease, { expiresAt: 1_000 }), { ok: false, reason: "invalid" });
  assert.equal(occupancy.expire(null as unknown as OccupancyLease), 0);
  assert.equal(occupancy.occupancy("missing-device", "a"), "free");
});
