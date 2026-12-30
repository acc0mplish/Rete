import assert from "node:assert/strict";
import {
  createSerialInstrumentSession, generatedSerialInstrument,
} from "../../../src/lib/serial-instrument-session.ts";

if (process.argv.length !== 3 || process.argv[2] !== "--synthetic") {
  process.stderr.write("Usage: node sample.mjs --synthetic\n");
  process.exit(2);
}

const session = createSerialInstrumentSession("usb-vm-fixture", {
  policyAllows: true, featureEnabled: true, runtimeEnabled: true, freeTier: true,
  controllerSupported: true, hostSupported: true, auditAvailable: true,
});
const generation = session.attach(generatedSerialInstrument);
assert.ok(generation);
assert.deepEqual(session.status(), { state: "pending" });
session.update({ type: "approve", generation });

const encoder = new TextEncoder();
const samples = [];
for (const milliunits of [1234, 2345]) {
  const expected = { milliunits, unit: "volt" };
  session.ingest(generation, encoder.encode(JSON.stringify(expected) + "\n"));
  const status = session.status();
  assert.equal(status.state, "active");
  assert.deepEqual(status.measurement, expected);
  samples.push(JSON.stringify({ milliunits: status.measurement.milliunits, unit: status.measurement.unit }));
}
process.stdout.write(samples.join("\n") + "\n");
