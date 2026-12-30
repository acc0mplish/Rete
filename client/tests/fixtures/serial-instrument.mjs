import assert from "node:assert/strict";
import { createReadStream } from "node:fs";
import {
  createSerialInstrumentSession, generatedSerialInstrument,
} from "../../src/lib/serial-instrument-session.ts";

const session = createSerialInstrumentSession("pty-fixture", {
  policyAllows: true, featureEnabled: true, runtimeEnabled: true, freeTier: true,
  controllerSupported: true, hostSupported: true, auditAvailable: true,
});
const sample = milliunits => ({ state: "active", measurement: { milliunits, unit: "volt" } });
const fragment = '{"milliunits":';
const reading = milliunits => `{"milliunits":${milliunits},"unit":"volt"}\n`;

async function readUntilDisconnect(fd, generation, phases) {
  const stream = createReadStream(null, { fd, highWaterMark: 64 });
  let index = 0;
  let bytes = 0;
  try {
    for await (const chunk of stream) {
      const phase = phases[index];
      assert.ok(phase, "unexpected serial bytes");
      session.ingest(generation, chunk);
      bytes += chunk.length;
      assert.ok(bytes <= phase.length, "unexpected serial byte count");
      if (bytes === phase.length) {
        assert.deepEqual(session.status(), phase.status);
        console.log(phase.ack);
        bytes = 0;
        index++;
      }
    }
  } catch (error) {
    if (error.code !== "EIO") throw error;
  } finally {
    session.update({ type: "unplug", generation });
  }
  assert.equal(index, phases.length, "disconnect before expected bytes");
  assert.deepEqual(session.status(), { state: "disconnected" });
}

const [firstFd, secondFd] = process.argv.slice(2).map(Number);
assert.ok(Number.isInteger(firstFd) && firstFd > 2);
assert.ok(Number.isInteger(secondFd) && secondFd > 2 && firstFd !== secondFd);
const first = session.attach(generatedSerialInstrument);
assert.ok(first);
session.update({ type: "approve", generation: first });
console.log("first-ready");
await readUntilDisconnect(firstFd, first, [
  { length: reading(1234).length, status: sample(1234), ack: "first-reading" },
  { length: fragment.length, status: sample(1234), ack: "partial-reading" },
]);

const second = session.attach(generatedSerialInstrument);
assert.ok(second);
assert.notEqual(second, first);
session.update({ type: "approve", generation: first });
assert.deepEqual(session.status(), { state: "pending" });
console.log("second-pending");
const pending = { state: "pending" };
const secondRead = readUntilDisconnect(secondFd, second, [
  { length: reading(555).length, status: pending, ack: "pending-reading" },
  { length: '999,"unit":"volt"}\n'.length, status: { state: "active", measurement: undefined }, ack: "stale-tail" },
  { length: reading(-2345).length, status: sample(-2345), ack: "second-reading" },
]);
// Resume after the pending read has been consumed, via an explicit fixture-only handshake.
process.stdin.setEncoding("utf8");
for await (const control of process.stdin) {
  assert.equal(control, "approve\n");
  session.update({ type: "approve", generation: second });
  console.log("second-approved");
  break;
}
await secondRead;
console.log("disconnected");
