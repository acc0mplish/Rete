import assert from "node:assert/strict";
import { test } from "node:test";
import {
  normalizeVaultError,
  parseVaultRequest,
  parseVaultSnapshot,
  vaultMessage,
  type VaultRequest,
  type VaultSnapshot,
} from "../src/lib/vault-protocol.ts";
import { createVaultRuntime } from "../src/lib/vault-runtime.ts";

const empty: VaultSnapshot = { selected: "off", providers: [], blocked: [], bindings: [] };
const filled: VaultSnapshot = {
  selected: "bitwarden",
  providers: ["onePassword", "bitwarden"],
  blocked: ["onePassword"],
  bindings: [{ server: "rete.example:443", code: "123456", provider: "bitwarden" }],
};
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("validates and cleans every closed vault request shape", () => {
  const valid: VaultRequest[] = [
    { action: "status" },
    { action: "cancel" },
    { action: "select", provider: "off" },
    { action: "select", provider: "onePassword" },
    { action: "bind", server: "s", code: "123456", provider: "onePassword", vaultId: "vault", itemId: "item" },
    { action: "bind", server: "s", code: "123456", provider: "bitwarden", itemId: "item" },
    { action: "remove", server: "s", code: "123456" },
    { action: "test", server: "s", code: "123456" },
  ];
  for (const request of valid) assert.deepEqual(parseVaultRequest(request), request);
  assert.deepEqual(
    parseVaultRequest({ action: "status", extra: "dropped" }),
    null,
  );

  const invalid: unknown[] = [
    null, undefined, [], {}, { action: "unknown" }, { action: "status", extra: true },
    { action: "select" }, { action: "select", provider: "off", extra: true },
    { action: "select", provider: "other" }, { action: "bind", server: "s", code: "1", provider: "off", itemId: "i" },
    { action: "bind", server: "", code: "1", provider: "onePassword", itemId: "i" },
    { action: "bind", server: "s", code: " ", provider: "onePassword", itemId: "i" },
    { action: "bind", server: "s", code: "1", provider: "onePassword", itemId: "i", vaultId: 1 },
    { action: "bind", server: "s", code: "1", provider: "onePassword", itemId: "i", other: "x" },
    { action: "remove", server: "s" }, { action: "test", server: "s", code: "1", provider: "bitwarden" },
    { action: "cancel", server: "s" }, Object.create({ action: "status" }),
  ];
  for (const value of invalid) assert.equal(parseVaultRequest(value), null, JSON.stringify(value) ?? "undefined");

  let reads = 0;
  const request = { action: "select", get provider() { reads += 1; return "off"; } };
  assert.equal(parseVaultRequest(request), null);
  assert.equal(reads, 0);
});

test("validates safe snapshots strictly and never reads accessors", () => {
  assert.deepEqual(parseVaultSnapshot(empty), empty);
  assert.deepEqual(parseVaultSnapshot(filled), filled);
  assert.equal(parseVaultSnapshot({ ...empty, extra: true }), null);
  assert.equal(parseVaultSnapshot({ ...empty, selected: "other" }), null);
  assert.equal(parseVaultSnapshot({ ...empty, providers: ["onePassword", "onePassword"] }), null);
  assert.equal(parseVaultSnapshot({ ...empty, blocked: ["off"] }), null);
  assert.equal(parseVaultSnapshot({ ...empty, bindings: [{ server: "s", code: "1", provider: "bitwarden", itemId: "i" }] }), null);
  assert.equal(parseVaultSnapshot({ ...empty, bindings: [{ server: "s", code: "1", provider: "bitwarden", vaultId: "v" }] }), null);
  assert.equal(parseVaultSnapshot({ ...empty, bindings: [{ server: "", code: "1", provider: "bitwarden" }] }), null);
  assert.equal(parseVaultSnapshot({ ...filled, bindings: [...filled.bindings, ...filled.bindings] }), null);
  assert.equal(parseVaultSnapshot({ ...empty, providers: new Array(2) }), null);
  assert.equal(parseVaultSnapshot({ ...empty, providers: Object.assign(["onePassword"], { extra: true }) }), null);
  assert.equal(parseVaultSnapshot(Object.assign(Object.create({ marker: true }), empty)), null);

  let reads = 0;
  const snapshot = { ...empty, get providers() { reads += 1; return []; } };
  assert.equal(parseVaultSnapshot(snapshot), null);
  assert.equal(reads, 0);
});

test("maps only closed error codes to fixed localized messages", () => {
  for (const code of ["cancelled", "unavailable", "denied", "invalid", "blocked", "missing", "busy", "not_installed", "failed"] as const) {
    assert.equal(normalizeVaultError(code), code);
    assert.ok(vaultMessage(code, "en").length > 0);
    assert.ok(vaultMessage(code, "ko").length > 0);
    assert.notEqual(vaultMessage(code, "en"), vaultMessage(code, "ko"));
  }
  assert.equal(normalizeVaultError(new Error("token=secret")), "failed");
  assert.equal(vaultMessage(new Error("token=secret"), "en").includes("secret"), false);
  assert.equal(vaultMessage("token=secret", "ko-KR"), vaultMessage("failed", "ko"));
  assert.equal(vaultMessage({ raw: "secret" }, "fr"), vaultMessage("failed", "en"));
  assert.equal(vaultMessage(new Error("busy"), "en"), vaultMessage("busy", "en"));
});

test("sends only the cleaned request to vault_settings and caches the snapshot", async () => {
  const calls: [string, unknown][] = [];
  const runtime = createVaultRuntime(async (command, args) => {
    calls.push([command, args]);
    return { ...filled, bindings: filled.bindings.map((row) => ({ ...row })) };
  });
  const result = await runtime.request({ action: "select", provider: "bitwarden" });
  assert.deepEqual(calls, [["vault_settings", { request: { action: "select", provider: "bitwarden" } }]]);
  assert.deepEqual(result, filled);
  assert.equal(runtime.getSnapshot(), result);
  assert.equal(Object.isFrozen(result), true);
  assert.equal(Object.isFrozen(result.bindings[0]), true);
});

test("rejects invalid requests, malformed replies and raw native errors with closed strings", async () => {
  let calls = 0;
  const scenarios: { kind: "reject" | "reply" | "throw"; value: unknown }[] = [
    { kind: "reject", value: "denied" },
    { kind: "reject", value: new Error("private token value") },
    { kind: "reply", value: { raw: "details" } },
    { kind: "throw", value: { secret: "raw" } },
  ];
  const runtime = createVaultRuntime((_command, _args) => {
    calls += 1;
    const scenario = scenarios.shift()!;
    if (scenario.kind === "throw") throw scenario.value;
    return scenario.kind === "reject" ? Promise.reject(scenario.value) : Promise.resolve(scenario.value);
  });

  await assert.rejects(runtime.request("bad" as unknown as VaultRequest), (error) => error === "invalid");
  assert.equal(calls, 0);
  const expected = ["denied", "failed", "failed", "failed"];
  for (const code of expected) {
    await assert.rejects(runtime.request({ action: "status" }), (error) => error === code && typeof error === "string");
  }
  assert.equal(runtime.getSnapshot(), null);
});

test("starts one shared status request, notifies every consumer and ignores stale replies", async () => {
  const calls: VaultRequest[] = [];
  type Pending = { promise: Promise<unknown>; resolve: (value: unknown) => void; reject: (reason: unknown) => void };
  const pending: Pending[] = [];
  const runtime = createVaultRuntime((_command, args) => {
    calls.push(args.request);
    const next = deferred<unknown>();
    pending.push(next);
    return next.promise;
  });
  const observed: number[] = [];
  const first = runtime.subscribe(() => observed.push(1));
  const second = runtime.subscribe(() => observed.push(2));
  assert.deepEqual(calls, [{ action: "status" }]);
  assert.equal(runtime.getSnapshot(), null);

  pending[0].resolve(filled);
  await flush();
  assert.deepEqual(runtime.getSnapshot(), filled);
  assert.deepEqual(observed.sort(), [1, 2]);

  const stale = runtime.request({ action: "status" });
  const current = runtime.request({ action: "select", provider: "off" });
  assert.equal(calls.length, 3);
  pending[1].resolve({ ...filled, selected: "onePassword" });
  await stale;
  assert.deepEqual(runtime.getSnapshot(), filled);

  pending[2].resolve(empty);
  await current;
  assert.deepEqual(runtime.getSnapshot(), empty);
  assert.equal(observed.length, 4);
  first();
  second();
});

test("hides the runtime when status detection fails, recovers on success and clears on a later failure", async () => {
  let calls = 0;
  let next = deferred<unknown>();
  const runtime = createVaultRuntime(() => {
    calls += 1;
    return next.promise;
  });
  const notifications: number[] = [];
  const unsubscribe = runtime.subscribe(() => notifications.push(1));
  assert.equal(calls, 1);
  next.reject(new Error("native secret text"));
  await flush();
  assert.equal(runtime.getSnapshot(), null);
  assert.equal(notifications.length, 0);

  next = deferred<unknown>();
  const recovered = runtime.request({ action: "status" });
  next.resolve(filled);
  assert.deepEqual(await recovered, filled);
  assert.deepEqual(runtime.getSnapshot(), filled);
  assert.equal(notifications.length, 1);

  next = deferred<unknown>();
  const failed = runtime.request({ action: "status" });
  next.reject("busy");
  await assert.rejects(failed, (error) => error === "busy");
  assert.equal(runtime.getSnapshot(), null);
  assert.equal(notifications.length, 2);
  unsubscribe();
  const again = runtime.subscribe(() => {});
  assert.equal(calls, 3);
  again();
});
