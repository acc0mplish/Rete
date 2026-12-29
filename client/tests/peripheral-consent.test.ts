import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PeripheralConsent,
  type PeripheralMediaResult,
  type SyntheticPeripheralDevice,
} from "../src/lib/peripheral-consent.ts";
import { PeripheralOccupancy, type OccupancyLease } from "../src/lib/peripheral-occupancy.ts";

const mic = { id: "mic-1", kind: "microphone", synthetic: true, driver: "ready", policy: "allow" } as const;
const cam = { id: "cam-1", kind: "camera", synthetic: true, driver: "ready", policy: "allow" } as const;
const usb = { id: "usb-1", kind: "peripheral", synthetic: true, driver: "ready", policy: "allow" } as const;

function setup(devices: readonly SyntheticPeripheralDevice[] = [mic]) {
  let now = 1_000;
  const occupancy = new PeripheralOccupancy(() => now);
  const consent = new PeripheralConsent(occupancy);
  for (const device of devices) assert.equal(consent.register(device), true);
  return { consent, occupancy, advance(ms: number) { now += ms; } };
}

function expectMedia(result: PeripheralMediaResult): OccupancyLease {
  if (!result.allowed) throw new Error(`Expected media to pass, got ${result.reason}`);
  return result.lease;
}

function denied(result: PeripheralMediaResult): string {
  assert.equal(result.allowed, false);
  return result.allowed ? "" : result.reason;
}

test("only synthetic devices of known kinds and settings register once", () => {
  const { consent } = setup([]);
  assert.equal(consent.register(mic), true);
  assert.equal(consent.register(cam), true);
  assert.equal(consent.register(usb), true);
  assert.equal(consent.register(mic), false);
  const invalid = [
    { ...mic, id: "raw-1", synthetic: false },
    { ...mic, id: "raw-2", kind: "screen" },
    { ...mic, id: "raw-3", driver: "missing-driver" },
    { ...mic, id: "raw-4", policy: "sometimes" },
    { ...mic, id: "" },
    null,
  ];
  for (const device of invalid) {
    assert.equal(consent.register(device as unknown as SyntheticPeripheralDevice), false);
  }
  assert.equal(consent.snapshot("session-a").length, 3);
});

test("media is blocked before approval and after revocation", () => {
  const { consent, occupancy } = setup();
  assert.equal(consent.consent("mic-1"), "pending");
  assert.equal(denied(consent.acquire("mic-1", "session-a")), "consent-required");
  assert.equal(occupancy.occupancy("mic-1", "session-a"), "free");
  assert.equal(consent.approve("mic-1"), true);
  assert.equal(consent.approve("mic-1"), false);
  const lease = expectMedia(consent.acquire("mic-1", "session-a"));
  assert.equal(expectMedia(consent.gate(lease)).token, lease.token);
  assert.equal(consent.revoke("mic-1"), true);
  assert.equal(consent.revoke("mic-1"), false);
  assert.equal(denied(consent.gate(lease)), "revoked");
  assert.equal(occupancy.occupancy("mic-1", "session-a"), "free");
  assert.equal(denied(consent.acquire("mic-1", "session-b")), "revoked");
  assert.equal(consent.approve("mic-1"), true);
  assert.equal(expectMedia(consent.acquire("mic-1", "session-b")).ownerId, "session-b");
});

test("rejected consent blocks media until approved again", () => {
  const { consent } = setup();
  assert.equal(consent.reject("mic-1"), true);
  assert.equal(consent.reject("mic-1"), false);
  assert.equal(consent.consent("mic-1"), "rejected");
  assert.equal(denied(consent.acquire("mic-1", "session-a")), "rejected");
  assert.equal(consent.approve("mic-1"), true);
  expectMedia(consent.acquire("mic-1", "session-a"));
  assert.equal(consent.reject("mic-1"), false);
});

test("driver missing, rejection, policy blocking, and occupancy conflict stay distinct", () => {
  const missing: SyntheticPeripheralDevice = {
    id: "missing-1", kind: "microphone", synthetic: true, driver: "missing", policy: "allow",
  };
  const blocked: SyntheticPeripheralDevice = {
    id: "blocked-1", kind: "camera", synthetic: true, driver: "ready", policy: "deny",
  };
  const { consent } = setup([mic, missing, blocked]);
  for (const id of ["mic-1", "missing-1", "blocked-1"]) consent.approve(id);
  assert.equal(denied(consent.acquire("missing-1", "session-a")), "driver-missing");
  assert.equal(denied(consent.acquire("blocked-1", "session-a")), "policy-blocked");
  expectMedia(consent.acquire("mic-1", "session-a"));
  assert.equal(denied(consent.acquire("mic-1", "session-b")), "in-use");
  const codes = consent.snapshot("session-b").map((entry) => entry.blocked);
  assert.deepEqual(codes.sort(), ["driver-missing", "in-use", "policy-blocked"]);
  const both: SyntheticPeripheralDevice = { ...missing, id: "both-1", policy: "deny" };
  assert.equal(consent.register(both), true);
  consent.approve("both-1");
  assert.equal(denied(consent.acquire("both-1", "session-a")), "driver-missing");
});

test("only the owning session can release its occupancy", () => {
  const { consent, occupancy } = setup([mic, cam, usb]);
  for (const id of ["mic-1", "cam-1", "usb-1"]) consent.approve(id);
  const micA = expectMedia(consent.acquire("mic-1", "session-a"));
  const camB = expectMedia(consent.acquire("cam-1", "session-b"));
  expectMedia(consent.acquire("usb-1", "session-a"));
  assert.equal(consent.release("mic-1", "session-b"), false);
  assert.equal(consent.release("cam-1", "session-a"), false);
  assert.equal(occupancy.holds(micA), true);
  assert.equal(occupancy.holds(camB), true);
  assert.equal(consent.release("mic-1", "session-a"), true);
  assert.equal(occupancy.holds(micA), false);
  assert.equal(consent.releaseOwner("session-a"), 1);
  assert.equal(occupancy.holds(camB), true);
  assert.equal(occupancy.occupancy("usb-1", "session-a"), "free");
});

test("replacement and expiry release only the matching owner's lease", () => {
  const { consent, occupancy, advance } = setup([mic, cam]);
  consent.approve("mic-1");
  consent.approve("cam-1");
  const first = expectMedia(consent.acquire("mic-1", "session-a", { expiresAt: 1_100 }));
  const renewed = expectMedia(consent.replace(first, { expiresAt: 1_500 }));
  assert.notEqual(renewed.token, first.token);
  assert.equal(denied(consent.gate(first)), "released");
  assert.equal(expectMedia(consent.gate(renewed)).token, renewed.token);
  assert.equal(denied(consent.replace(first)), "released");
  const camLease = expectMedia(consent.acquire("cam-1", "session-b", { expiresAt: 1_100 }));
  advance(100);
  assert.equal(consent.expire(), 1);
  assert.equal(occupancy.holds(camLease), false);
  assert.equal(occupancy.holds(renewed), true);
  assert.equal(occupancy.holds(first), false);
  advance(400);
  assert.equal(denied(consent.gate(renewed)), "released");
  assert.equal(occupancy.occupancy("mic-1", "session-b"), "free");
  const next = expectMedia(consent.acquire("mic-1", "session-b"));
  assert.equal(consent.expire(), 0);
  assert.equal(occupancy.holds(next), true);
});

test("revocation and removal free occupancy without touching other devices", () => {
  const { consent, occupancy } = setup([mic, cam]);
  consent.approve("mic-1");
  consent.approve("cam-1");
  const micLease = expectMedia(consent.acquire("mic-1", "session-a"));
  const camLease = expectMedia(consent.acquire("cam-1", "session-a"));
  assert.equal(consent.remove("mic-1"), true);
  assert.equal(consent.remove("mic-1"), false);
  assert.equal(occupancy.holds(micLease), false);
  assert.equal(occupancy.holds(camLease), true);
  assert.equal(consent.snapshot("session-a").length, 1);
  assert.equal(consent.revoke("cam-1"), true);
  assert.equal(occupancy.holds(camLease), false);
  assert.equal(denied(consent.gate(camLease)), "revoked");
  assert.equal(consent.remove(""), false);
});

test("unknown devices, bad requests, and snapshots expose no owner records", () => {
  const { consent } = setup();
  assert.equal(denied(consent.acquire("absent", "session-a")), "unknown-device");
  assert.equal(denied(consent.acquire("mic-1", " ")), "invalid-request");
  assert.equal(denied(consent.gate(null as unknown as OccupancyLease)), "invalid-request");
  assert.equal(denied(consent.replace({} as OccupancyLease)), "invalid-request");
  assert.equal(consent.approve("absent"), false);
  assert.equal(consent.reject("absent"), false);
  assert.equal(consent.revoke("absent"), false);
  assert.equal(consent.consent("absent"), undefined);
  assert.equal(consent.release("absent", "session-a"), false);
  const raw = { ...mic, id: "nonsynthetic", synthetic: false };
  assert.equal(consent.register(raw as unknown as SyntheticPeripheralDevice), false);
  assert.equal(denied(consent.acquire("mic-1", "session-a")), "consent-required");
  consent.approve("mic-1");
  assert.equal(denied(consent.acquire("mic-1", "session-a", { expiresAt: 1_000 })), "invalid-request");
  const snapshot = consent.snapshot("session-owner-secret");
  assert.equal(snapshot.length, 1);
  assert.equal(Object.hasOwn(snapshot[0], "ownerId"), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /session-owner-secret/);
  assert.equal(snapshot[0].synthetic, true);
  assert.equal(snapshot[0].blocked, undefined);
});
