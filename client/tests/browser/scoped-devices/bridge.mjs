import { createInterface } from "node:readline";
import { deviceFixture } from "../../../../integration/management/organization/scoped-devices/fixture.mjs";

const cleanups = [];
try {
  const fixture = await deviceFixture({ after: callback => cleanups.push(callback) });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of input) {
    const message = JSON.parse(line);
    let response;
    if (message.op === "request") {
      response = await fixture.request(message.command);
    } else if (message.op === "revoke") {
      await fixture.revoke();
      response = { revoked: true };
    } else {
      throw new Error("Unknown scoped-device bridge operation");
    }
    process.stdout.write(JSON.stringify(response) + "\n");
  }
} finally {
  const errors = [];
  for (const cleanup of cleanups.reverse()) {
    try {
      await cleanup();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, "Scoped-device fixture cleanup failed");
}
