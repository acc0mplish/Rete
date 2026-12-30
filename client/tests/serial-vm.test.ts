import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createSerialInstrumentSession, generatedSerialInstrument,
} from "../src/lib/serial-instrument-session.ts";

const script = fileURLToPath(new URL("./fixtures/serial-vm/sample.mjs", import.meta.url));
const first = '{"milliunits":1234,"unit":"volt"}\n';
const second = '{"milliunits":2345,"unit":"volt"}\n';
const encode = (value: string) => new TextEncoder().encode(value);
const gates = {
  policyAllows: true, featureEnabled: true, runtimeEnabled: true, freeTier: true,
  controllerSupported: true, hostSupported: true, auditAvailable: true,
};

function runFixture(args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8", input: '{"milliunits":777,"unit":"volt"}\n', timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("USB VM generator emits only the approved canonical frames and ignores stdin", () => {
  const result = runFixture(["--synthetic"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.equal(result.stdout, first + second);
});

test("USB VM generator rejects missing, unknown, repeated, and extra arguments", () => {
  for (const args of [[], ["--device"], ["--synthetic=1234"],
    ["--synthetic", "--synthetic"], ["--synthetic", second]]) {
    const result = runFixture(args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
  }
});

test("fixture identity, policy gate, and matching approval are required", () => {
  const session = createSerialInstrumentSession("usb-vm-test", gates);
  assert.equal(session.attach({ ...generatedSerialInstrument }), undefined);
  assert.deepEqual(session.status(), { state: "rejected", reason: "unknownDevice" });
  const denied = createSerialInstrumentSession("usb-vm-test", { ...gates, policyAllows: false });
  assert.equal(denied.attach(generatedSerialInstrument), undefined);
  assert.deepEqual(denied.status(), { state: "rejected", reason: "policyDenied" });

  const generation = session.attach(generatedSerialInstrument);
  assert.ok(generation);
  session.update({ type: "approve", generation: Symbol() });
  session.ingest(generation, encode(first));
  assert.deepEqual(session.status(), { state: "pending" });
  session.update({ type: "approve", generation });
  session.ingest(generation, encode('{"milliunits":1234,"unit":"ampere"}\n'));
  assert.deepEqual(session.status(), { state: "active", measurement: undefined });
});

test("approval withdrawal, gate withdrawal, and session replacement discard fixture bytes", () => {
  for (const event of ["revoke", "gates", "session"] as const) {
    const session = createSerialInstrumentSession("usb-vm-test", gates);
    const generation = session.attach(generatedSerialInstrument);
    assert.ok(generation);
    session.update({ type: "approve", generation });
    session.ingest(generation, encode(first + second.slice(0, 12)));
    assert.deepEqual(session.status(), {
      state: "active", measurement: { milliunits: 1234, unit: "volt" },
    });

    if (event === "revoke") session.update({ type: event, generation });
    if (event === "gates") {
      session.update({ type: event, gates: { ...gates, auditAvailable: false } });
      assert.deepEqual(session.status(), { state: "rejected", reason: "auditUnavailable" });
      session.update({ type: event, gates });
    }
    if (event === "session") session.update({ type: event, session: "replacement" });
    session.update({ type: "approve", generation });
    session.ingest(generation, encode(second.slice(12) + second));
    assert.deepEqual(session.status(), { state: event === "session" ? "disconnected" : "revoked" });
  }
});
