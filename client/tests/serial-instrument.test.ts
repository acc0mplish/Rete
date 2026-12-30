import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSerialInstrumentSession, generatedSerialInstrument,
} from "../src/lib/serial-instrument-session.ts";
import { unsupportedUsbKinds, type SerialPreviewGates } from "../src/lib/usb-preview-policy.ts";

const gates: SerialPreviewGates = {
  policyAllows: true, featureEnabled: true, runtimeEnabled: true, freeTier: true,
  controllerSupported: true, hostSupported: true, auditAvailable: true,
};
const encode = (value: string) => new TextEncoder().encode(value);
const frame = '{"milliunits":1234,"unit":"volt"}\n';
const sample = { state: "active", measurement: { milliunits: 1234, unit: "volt" } };

function pending(gateValues = gates) {
  const serial = createSerialInstrumentSession("original", gateValues);
  const generation = serial.attach(generatedSerialInstrument);
  assert.ok(generation);
  return { serial, generation };
}

test("only the trusted descriptor can attach, with a specific rejection per denied class", () => {
  const serial = createSerialInstrumentSession("original", gates);
  for (const kind of unsupportedUsbKinds) {
    assert.equal(serial.attach({ kind }), undefined);
    assert.deepEqual(serial.status(), { state: "rejected", reason: kind });
  }
  for (const device of [{ ...generatedSerialInstrument }, { kind: "physicalSerialInstrument" }]) {
    assert.equal(serial.attach(device), undefined);
    assert.deepEqual(serial.status(), { state: "rejected", reason: "unknownDevice" });
  }
  assert.ok(serial.attach(generatedSerialInstrument));
  assert.equal(serial.attach(generatedSerialInstrument), undefined);
});

test("approval permits only bounded voltage frames and drops data queued before approval", () => {
  const { serial, generation } = pending();
  serial.ingest(generation, encode(frame.slice(0, 12)));
  serial.update({ type: "approve", generation });
  serial.ingest(generation, encode(frame.slice(12)));
  for (const rejected of [
    '{"milliunits":1000000001,"unit":"volt"}', '{"milliunits":1.1,"unit":"volt"}',
    '{"milliunits":1,"unit":"ampere"}', '{"milliunits":1,"unit":"volt","extra":0}',
    " ".repeat(65) + frame.trimEnd(), "\x00" + frame.trimEnd(),
  ]) {
    serial.ingest(generation, encode(rejected + "\n"));
    assert.deepEqual(serial.status(), { state: "active", measurement: undefined });
  }
  serial.ingest(generation, encode(frame.slice(0, 8)));
  serial.ingest(generation, encode(frame.slice(8)));
  assert.deepEqual(serial.status(), sample);
});

test("serial integers are checked before rounding or duplicate field collapse", () => {
  const { serial, generation } = pending();
  serial.update({ type: "approve", generation });
  serial.ingest(generation, encode(frame));
  for (const invalid of [
    ...["1000000000.00000001", "-1000000000.00000001", "1.00000000000000001",
      "1e-999", "1e999", "-1000000001", "99999999999999999999", "01", "+1", "1.", '"1"']
      .map(n => '{"unit":"volt","milliunits":' + n + '}'),
    '{"milliunits":1,"milliunits":2,"unit":"volt"}',
    '{"unit":"ampere","milliunits":1,"unit":"volt"}',
    '{"milliunits":1,"milli\\u0075nits":2,"unit":"volt"}',
    '{"milliunits":1,"unit":"volt",}',
  ]) {
    serial.ingest(generation, encode(invalid + "\n"));
    assert.deepEqual(serial.status(), sample, invalid);
  }
  for (const milliunits of [-1000000000, 0, 1000000000]) {
    serial.ingest(generation, encode(' { "unit" : "volt" , "milliunits" : ' + milliunits + ' } \n'));
    assert.deepEqual(serial.status(), { state: "active", measurement: { milliunits, unit: "volt" } });
  }
});

test("each gate denies attachment and invalidates a partial read even after gate recovery", () => {
  for (const gate of Object.keys(gates) as (keyof SerialPreviewGates)[]) {
    const denied = { ...gates, [gate]: false };
    assert.equal(createSerialInstrumentSession("original", denied).attach(generatedSerialInstrument), undefined);
    const { serial, generation } = pending();
    serial.update({ type: "approve", generation });
    serial.ingest(generation, encode(frame + frame.slice(0, 8)));
    serial.update({ type: "gates", gates: denied });
    assert.equal(serial.status().state, "rejected");
    serial.update({ type: "gates", gates });
    serial.update({ type: "approve", generation });
    serial.ingest(generation, encode(frame.slice(8)));
    assert.deepEqual(serial.status(), { state: "revoked" });
  }
});

test("unplug, revocation, and session replacement discard partial and late reads", () => {
  for (const action of ["unplug", "revoke", "session"] as const) {
    const { serial, generation } = pending();
    serial.update({ type: "approve", generation });
    serial.ingest(generation, encode(frame + frame.slice(0, 8)));
    if (action === "session") serial.update({ type: action, session: "next" });
    else serial.update({ type: action, generation });
    assert.deepEqual(serial.status(), { state: action === "revoke" ? "revoked" : "disconnected" });
    if (action === "revoke") serial.update({ type: "unplug", generation });
    const next = serial.attach(generatedSerialInstrument);
    assert.ok(next);
    assert.notEqual(next, generation);
    serial.update({ type: "approve", generation });
    serial.ingest(next, encode(frame));
    assert.deepEqual(serial.status(), { state: "pending" });
    serial.update({ type: "approve", generation: next });
    serial.ingest(generation, encode(frame));
    serial.ingest(next, encode(frame.slice(8)));
    assert.deepEqual(serial.status(), { state: "active", measurement: undefined });
    serial.ingest(next, encode(frame));
    assert.deepEqual(serial.status(), sample);
  }
});

test("accessors and untyped update calls cannot register devices or inject samples", () => {
  const serial = createSerialInstrumentSession("original", gates);
  let reads = 0;
  const fake = { get kind() { return ++reads === 1 ? "hid" : generatedSerialInstrument.kind; } };
  assert.equal(serial.attach(fake), undefined);
  assert.equal(reads, 0);
  serial.update({ type: "attach", device: generatedSerialInstrument } as never);
  assert.deepEqual(serial.status(), { state: "rejected", reason: "unknownDevice" });
  for (let i = 0; i < 2; i++) {
    const generation = serial.attach(generatedSerialInstrument);
    assert.ok(generation);
    serial.update({ type: "approve", generation });
    serial.update({ type: "sample", generation, measurement: sample.measurement } as never);
    assert.deepEqual(serial.status(), { state: "active", measurement: undefined });
    serial.ingest(generation, encode(frame + frame));
    assert.deepEqual(serial.status(), sample);
    serial.update({ type: "revoke", generation });
    serial.update({ type: "approve", generation });
    serial.ingest(generation, encode(frame));
    assert.deepEqual(serial.status(), { state: "revoked" });
    serial.update({ type: "unplug", generation });
  }
});
