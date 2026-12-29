import assert from "node:assert/strict";
import { test } from "node:test";
import { filterSyntheticSerialDevices, usbStatusDisplay } from "../src/lib/usb-passthrough.ts";

test("only synthetic serial instruments pass the device filter", () => {
  const instrument = { kind: "syntheticSerialInstrument" };
  const blocked = ["securityKey", "dongle", "storage", "hid", "composite", "isochronous",
    "unknown", "serial", "physicalSerialInstrument"].map((kind) => ({ kind }));
  assert.deepEqual(filterSyntheticSerialDevices([
    ...blocked, null, "syntheticSerialInstrument", {}, Object.create(instrument), instrument,
  ]), [instrument]);
});

test("displays known localized statuses and rejection reasons", () => {
  assert.equal(usbStatusDisplay({ state: "pending" }, "en").label, "Awaiting approval");
  assert.equal(usbStatusDisplay({ state: "revoked" }, "ko").label, "승인 회수됨");
  assert.equal(usbStatusDisplay({ state: "rejected", reason: "storage" }, "ko").label,
    "저장 장치 차단됨");
});

test("unknown, inherited lookup keys and arbitrary device text get a safe fallback", () => {
  for (const reason of ["<img onerror=alert(1)>", "constructor", "__proto__", "active", undefined]) {
    assert.deepEqual(usbStatusDisplay({ state: "rejected", reason, label: "raw device name" }, "en"),
      { label: "Instrument unavailable" });
  }
  assert.deepEqual(usbStatusDisplay({ state: "<script>" }, "en"), { label: "Instrument unavailable" });
});

test("measurement display requires an active status and bounded typed values", () => {
  const measurement = { milliunits: -1234, unit: "volt" };
  assert.equal(usbStatusDisplay({ state: "active", measurement }, "en").measurement, "-1.234 V");
  for (const state of ["pending", "disconnected", "revoked", "rejected"]) {
    assert.equal(usbStatusDisplay({ state, measurement }, "ko").measurement, undefined);
  }
  for (const invalid of [
    { ...measurement, unit: "<script>" }, { ...measurement, unit: "__proto__" },
    { ...measurement, milliunits: Infinity }, { ...measurement, milliunits: 1.25 },
    { ...measurement, milliunits: 1_000_000_001 },
  ]) {
    assert.equal(usbStatusDisplay({ state: "active", measurement: invalid }, "en").measurement,
      undefined);
  }
});
