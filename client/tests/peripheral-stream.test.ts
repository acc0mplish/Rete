import assert from "node:assert/strict";
import { test } from "node:test";
import { PeripheralConsent, type SyntheticPeripheralDevice } from "../src/lib/peripheral-consent.ts";
import { PeripheralOccupancy } from "../src/lib/peripheral-occupancy.ts";
import { openPeripheralStream, PERIPHERAL_PENDING_LIMIT } from "../src/lib/peripheral-stream.ts";

const mic = { id: "mic", kind: "microphone", synthetic: true, driver: "ready", policy: "allow" } as const;

function setup(device: SyntheticPeripheralDevice = mic) {
  let now = 0;
  const occupancy = new PeripheralOccupancy(() => now);
  const consent = new PeripheralConsent(occupancy);
  assert.ok(consent.register(device));
  return { consent, occupancy, expire() { now = 10; } };
}

function open(consent: PeripheralConsent, owner = "session", expiresAt?: number) {
  const result = openPeripheralStream(consent, mic.id, owner, { expiresAt });
  if (!result.allowed) throw new Error(result.reason);
  return result.channel;
}

test("approval, driver, policy, kind and exclusive occupancy gate the channel", () => {
  const { consent } = setup();
  const attempt = (controller: PeripheralConsent, owner = "session") =>
    openPeripheralStream(controller, mic.id, owner);
  assert.deepEqual(attempt(consent), { allowed: false, reason: "consent-required" });
  assert.ok(consent.reject(mic.id));
  assert.deepEqual(attempt(consent), { allowed: false, reason: "rejected" });
  assert.ok(consent.approve(mic.id));
  const channel = open(consent);
  for (const owner of ["session", "other"]) {
    assert.deepEqual(attempt(consent, owner), { allowed: false, reason: "in-use" });
  }
  channel.stop();
  open(consent, "other").stop();

  for (const [overrides, reason] of [
    [{ driver: "missing" }, "driver-missing"],
    [{ policy: "deny" }, "policy-blocked"],
    [{ kind: "peripheral" }, "unsupported-kind"],
  ] as const) {
    const { consent: blocked, occupancy } = setup({ ...mic, ...overrides });
    assert.ok(blocked.approve(mic.id));
    assert.deepEqual(attempt(blocked), { allowed: false, reason });
    assert.equal(occupancy.holder(mic.id), undefined);
  }
});

test("queued PCM contains real sample bytes, stays bounded and audits counters only", () => {
  const { consent } = setup();
  consent.approve(mic.id);
  const channel = open(consent);
  assert.equal(channel.read(), undefined);
  for (let i = 0; i < PERIPHERAL_PENDING_LIMIT; i++) assert.equal(channel.produce(), "queued");
  assert.equal(channel.produce(), "full");
  const sample = channel.read();
  assert.equal(sample?.format, "pcm-s16le");
  if (sample?.format !== "pcm-s16le") throw new Error("Expected PCM");
  assert.equal(sample.sampleRate, 8000);
  const expected = Array.from({ length: 160 }, (_, index) => index % 20 < 10 ? [0, 16] : [0, 240]).flat();
  assert.deepEqual(Array.from(sample.bytes), expected);
  sample.bytes.fill(0);
  assert.deepEqual(Array.from(channel.read()!.bytes), expected);
  assert.equal(channel.produce(), "queued");
  channel.stop();
  channel.stop();
  assert.equal(channel.read(), undefined);
  assert.equal(channel.produce(), "detached");
  assert.deepEqual(channel.audit(), {
    queued: PERIPHERAL_PENDING_LIMIT + 1, delivered: 2, discarded: PERIPHERAL_PENDING_LIMIT - 1, detached: true,
  });
  assert.equal(consent.occupancy.holder(mic.id), undefined);
});

for (const action of ["revoke", "remove", "replace", "release", "releaseOwner", "expire", "occupancyRelease"] as const) {
  test(`${action} blocks already-queued bytes before detach notification`, async () => {
    const { consent, occupancy, expire } = setup();
    consent.approve(mic.id);
    const channel = open(consent, "session", 10);
    const old = occupancy.holder(mic.id)!;
    assert.equal(channel.produce(), "queued");
    switch (action) {
      case "revoke": assert.ok(consent.revoke(mic.id)); break;
      case "remove": assert.ok(consent.remove(mic.id)); break;
      case "replace": assert.ok(consent.replace(old).allowed); break;
      case "release": assert.ok(consent.release(mic.id, "session")); break;
      case "releaseOwner": assert.equal(consent.releaseOwner("session"), 1); break;
      case "expire": expire(); break;
      case "occupancyRelease": assert.equal(occupancy.releaseOwner("session"), 1); break;
    }
    assert.equal(channel.read(), undefined);
    assert.equal(channel.produce(), "detached");
    await Promise.resolve();
    assert.deepEqual(channel.audit(), { queued: 1, delivered: 0, discarded: 1, detached: true });

    if (action === "replace") {
      const replacement = occupancy.holder(mic.id);
      assert.ok(replacement && replacement !== old);
      channel.stop();
      assert.equal(occupancy.holder(mic.id), replacement);
      assert.ok(consent.releaseLease(replacement));
    } else {
      assert.equal(occupancy.holder(mic.id), undefined);
      if (action === "remove") assert.ok(consent.register(mic));
      consent.approve(mic.id);
      const fresh = open(consent);
      channel.stop();
      assert.equal(fresh.read(), undefined);
      assert.equal(fresh.produce(), "queued");
      assert.ok(fresh.read());
      fresh.stop();
    }
  });
}

test("detachment drops abandoned pending data without a consumer polling", async () => {
  const { consent, expire } = setup();
  consent.approve(mic.id);
  const channel = open(consent, "session", 10);
  assert.equal(channel.produce(), "queued");
  expire();
  assert.equal(consent.expire(), 1);
  await Promise.resolve();
  assert.deepEqual(channel.audit(), { queued: 1, delivered: 0, discarded: 1, detached: true });
});
