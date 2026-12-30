import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkWindowsLocalReadiness,
  parseWindowsLocalReadiness,
  type WindowsLocalReadiness,
} from "../src/lib/windowsLocalReadiness.ts";

const connected = {
  install: "system",
  service: "running",
  tray: "running",
  console: "current",
  agent: "connected",
} as const satisfies WindowsLocalReadiness;

test("validates all 288 combinations of the five enum fields", () => {
  const pairs = {
    system: ["running/unknown", "stopped/unknown", "unknown/unknown"],
    user: ["not-applicable/not-applicable"],
    unknown: ["unknown/unknown"],
  };
  const disconnected = [
    "running/current", "running/different", "stopped/current", "stopped/different",
  ];
  for (const install of ["system", "user", "unknown"] as const) {
    for (const service of ["running", "stopped", "not-applicable", "unknown"]) {
      for (const tray of ["running", "unknown"]) {
        for (const console of ["current", "different", "unknown"]) {
          for (const agent of ["connected", "disconnected", "not-applicable", "unknown"]) {
            const input = { install, service, tray, console, agent };
            const accepted = pairs[install].includes(`${service}/${agent}`) ||
              (install === "system" && agent === "disconnected" && tray === "running" &&
                disconnected.includes(`${service}/${console}`)) ||
              Object.entries(connected).every(([key, value]) => input[key as keyof typeof connected] === value);
            assert.deepEqual(parseWindowsLocalReadiness(input), accepted ? input : null, JSON.stringify(input));
          }
        }
      }
    }
  }
});

test("rejects disconnected when any required observation is unknown", () => {
  const disconnected = { ...connected, agent: "disconnected" };
  for (const key of ["service", "tray", "console"]) {
    assert.equal(parseWindowsLocalReadiness({ ...disconnected, [key]: "unknown" }), null, key);
  }
  assert.equal(parseWindowsLocalReadiness({
    ...disconnected, service: "unknown", tray: "unknown", console: "unknown",
  }), null);
});

test("requires exactly five own enumerable data properties", () => {
  const { console: _omitted, ...missing } = connected;
  const invalid = [
    null,
    undefined,
    true,
    JSON.stringify(connected),
    Object.assign([], connected),
    missing,
    { ...missing, [Symbol("console")]: "current" },
    { ...connected, extra: "private" },
    { ...connected, [Symbol("extra")]: true },
    { ...connected, ["__proto__"]: {} },
    { ...connected, constructor: {} },
    Object.assign(Object.create({ extra: true }), connected),
    Object.assign(Object.create({ console: "current" }), missing),
    Object.defineProperty({ ...connected }, "extra", { value: true }),
    Object.defineProperty({ ...connected }, "console", { enumerable: false }),
    ...Object.keys(connected).map((key) => ({ ...connected, [key]: "invalid" })),
    { ...connected, tray: new String("running") },
  ];
  for (const input of invalid) assert.equal(parseWindowsLocalReadiness(input), null);

  const nullPrototype = Object.assign(Object.create(null), connected);
  assert.deepEqual(parseWindowsLocalReadiness(nullPrototype), connected);
  const frozen = Object.freeze({ ...connected });
  const parsed = parseWindowsLocalReadiness(frozen);
  assert.deepEqual(parsed, connected);
  assert.notEqual(parsed, frozen);
});

test("rejects accessors without invoking them and contains descriptor exceptions", () => {
  let reads = 0;
  const getter = {
    ...connected,
    get agent() {
      reads += 1;
      return "connected";
    },
  };
  const setter = Object.defineProperty({ ...connected }, "agent", { set(_value: unknown) {} });
  const proxy = new Proxy(connected, {
    getOwnPropertyDescriptor() {
      throw new Error("synthetic descriptor failure");
    },
  });
  for (const input of [getter, setter, proxy]) assert.equal(parseWindowsLocalReadiness(input), null);
  assert.equal(reads, 0);
});

test("requests host_state with only windowsReadiness: true and waits for its reply", async () => {
  const calls: unknown[][] = [];
  let respond!: (value: unknown) => void;
  const reply = new Promise<unknown>((resolve) => { respond = resolve; });
  const pending = checkWindowsLocalReadiness((...args) => {
    calls.push(args);
    return reply;
  });
  assert.deepEqual(calls, [["host_state", { windowsReadiness: true }]]);
  respond(connected);
  assert.deepEqual(await pending, connected);
});

test("maps unsupported, malformed, synchronous, and late asynchronous failures to null", async () => {
  assert.equal(await checkWindowsLocalReadiness(async () => null), null);
  assert.equal(await checkWindowsLocalReadiness(async () => ({ ...connected, service: "stopped" })), null);
  assert.equal(await checkWindowsLocalReadiness(() => {
    throw new Error("synthetic synchronous failure");
  }), null);
  let rejectReply!: (reason: unknown) => void;
  const pending = checkWindowsLocalReadiness(() => new Promise((_resolve, reject) => { rejectReply = reject; }));
  rejectReply(new Error("synthetic async failure"));
  assert.equal(await pending, null);
});
