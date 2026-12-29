import assert from "node:assert/strict";
import { test } from "node:test";
import { bindHistoryDevice, captureHistoryDevice, resolveHistoryDevices } from "../src/lib/history-device.ts";
import { HISTORY_GENERATION_KEY } from "../src/lib/local-tool-preferences.ts";
import { createBrowserHistory, HISTORY_KEY } from "../src/lib/session-history-storage.ts";
import { HISTORY_RETENTION_MS, historyMatches, type HistoryEntry } from "../src/lib/session-history.ts";

const device = {
  server: "relay.invalid", code: "123456", hostKey: "ab".repeat(32),
  name: "샘플 기기", resume: [7, 4],
};
const other = { ...device, server: "other.invalid" };
const row = { timestamp: 100, type: "desktop", durationSeconds: 20, status: "ended" } as const;

test("binding requires one exact saved host key, relay and code and uses a fresh salt", async () => {
  const first = await bindHistoryDevice(device, [device]);
  const second = await bindHistoryDevice(device, [device]);
  assert.ok(first && second);
  assert.notEqual(first.salt, second.salt);
  assert.notEqual(first.digest, second.digest);
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  for (const replacement of [
    other,
    { ...device, code: "654321" },
    { ...device, hostKey: device.hostKey.toUpperCase() },
    { ...device, hostKey: null },
  ]) {
    assert.equal(await bindHistoryDevice(device, [replacement]), undefined);
    assert.deepEqual(await resolveHistoryDevices([first], [replacement], device.server), [undefined]);
  }
  assert.equal(await bindHistoryDevice(device, [device, { ...device }]), undefined);
  assert.deepEqual(await resolveHistoryDevices([first], [device, { ...device }], device.server), [undefined]);
  assert.deepEqual(await resolveHistoryDevices([first], [device, other], other.server), [undefined]);
  const renamed = { ...device, name: "새 이름" };
  const [match, anonymous] = await resolveHistoryDevices([first, undefined], [renamed, other], device.server);
  assert.equal(match, renamed);
  assert.equal(anonymous, undefined);
  assert.ok(historyMatches([match.name], "새 이름"));
});

for (const savedFirst of [false, true]) {
  test(`first hello binds the authenticated device when saved ${savedFirst ? "before" : "after"} observation`, async () => {
    const session = { ...device, state: "live", mode: "desktop", viewOnlyLocked: false };
    let devices = savedFirst ? [device] : [];
    const finish = captureHistoryDevice(session, () => devices);
    devices = [device];
    session.state = "closed";
    const binding = await finish();
    assert.ok(binding);
    assert.deepEqual(await resolveHistoryDevices([binding], devices, device.server), [device]);
  });
}

test("completion cannot upgrade an ineligible session or follow a changed identity", async () => {
  const live = { ...device, state: "live", mode: "desktop", viewOnlyLocked: false };
  for (const change of [
    { server: other.server }, { code: "654321" }, { hostKey: "cd".repeat(32) },
    { mode: "viewOnly" }, { viewOnlyLocked: true },
  ]) {
    const session = { ...live };
    const finish = captureHistoryDevice(session, () => [session]);
    Object.assign(session, change);
    assert.equal(await finish(), undefined);
  }
  for (const state of ["pending", "closed"]) {
    const session = { ...live, state };
    const finish = captureHistoryDevice(session, () => [device]);
    session.state = "live";
    assert.equal(await finish(), undefined);
  }
  let allowed = true;
  const finish = captureHistoryDevice(live, () => allowed ? [device] : undefined);
  allowed = false;
  assert.equal(await finish(), undefined);
});

// Offline browser storage and lock fixture. Two windows share state without delivering storage events.
async function browserFixture() {
  const binding = await bindHistoryDevice(device, [device]);
  assert.ok(binding);
  const values = new Map<string, string>();
  const target = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
  let now = row.timestamp;
  let enabled = true;
  let queue = Promise.resolve();
  const request = (name: string, run: () => void) => {
    assert.equal(name, HISTORY_KEY);
    const next = queue.then(run);
    queue = next.catch(() => {});
    return next;
  };
  const open = () => createBrowserHistory(() => target, () => enabled,
    () => {}, () => () => {}, request, () => now);
  const a = open();
  const b = open();
  await a.setEnabled(true);
  const generation = a.captureGeneration();
  assert.ok(generation);
  const bound = { ...row, device: binding };
  await a.append(row, generation);
  const tainted = { ...bound, ...device, device: { ...binding, resume: device.resume } };
  await a.append(tainted, generation);
  b.refresh();
  assert.deepEqual(JSON.parse(values.get(HISTORY_KEY)!), [bound, row]);
  const persisted = b.getSnapshot().entries.find((entry) => entry.device);
  assert.ok(persisted);
  return {
    a, b, values, generation, bound: a.getSnapshot().entries[0], persisted,
    expire: () => { now += HISTORY_RETENTION_MS; },
    disableTool: () => { enabled = false; },
  };
}

test("clear queued behind a same-generation duplicate append preserves both copies until retry", async () => {
  const { a, b, values, generation, bound } = await browserFixture();
  const rendered = a.getSnapshot().entries;
  const append = b.append(bound, generation);
  await Promise.all([append, a.clear(rendered)]);
  const entries = [bound, bound, row];
  assert.equal(values.get(HISTORY_GENERATION_KEY), generation);
  assert.deepEqual(JSON.parse(values.get(HISTORY_KEY)!), entries);
  assert.deepEqual(a.getSnapshot(), { enabled: true, entries, error: false, deleteConflict: true });
  await a.clear(a.getSnapshot().entries);
  assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [], error: false });
});

test("clear accepts a rendered list after expiry and a freshly loaded empty list", async () => {
  const { a, b, expire } = await browserFixture();
  const rendered = a.getSnapshot().entries;
  expire();
  await a.clear(rendered);
  assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [], error: false });
  b.refresh();
  await b.clear(b.getSnapshot().entries);
  assert.deepEqual(b.getSnapshot(), { enabled: true, entries: [], error: false });
});

for (const operation of ["remove", "clear"] as const) {
  test(`queued peer ${operation} reports a conflict and refreshes after another row is deleted`, async () => {
    const { a, b, values, generation, bound } = await browserFixture();
    const remaining = b.getSnapshot().entries.find((entry) => !entry.device);
    assert.ok(remaining);
    const first = a.remove(bound);
    const second = operation === "clear" ? b.clear() : b.remove(remaining);
    assert.equal(values.get(HISTORY_GENERATION_KEY), generation);
    await Promise.all([first, second]);
    assert.deepEqual(a.getSnapshot(), { enabled: true, entries: [row], error: false });
    const conflict = { enabled: true, entries: [row], error: false, deleteConflict: true };
    assert.deepEqual(b.getSnapshot(), conflict);
    assert.deepEqual(JSON.parse(values.get(HISTORY_KEY)!), [row]);
    assert.notEqual(values.get(HISTORY_GENERATION_KEY), generation);
    b.refresh();
    assert.deepEqual(b.getSnapshot(), conflict);
    await b.clear();
    assert.deepEqual(b.getSnapshot(), { enabled: true, entries: [], error: false });
  });
}

for (const operation of ["remove", "clear", "reset"] as const) {
  test(`peer ${operation} rejects a stale click and a delayed completion`, async () => {
    const { a, b, values, generation, bound, persisted } = await browserFixture();
    let opens = 0;
    await b.useEntry(persisted, () => { opens++; });
    assert.equal(opens, 1);
    const deletion = operation === "remove" ? a.remove(bound)
      : operation === "clear" ? a.clear()
        : a.setEnabled(false);
    const staleClick = b.useEntry(persisted, () => { opens++; });
    await Promise.all([deletion, staleClick, b.append(bound, generation)]);
    assert.equal(opens, 1);
    assert.equal(b.getSnapshot().error, false);
    assert.deepEqual(JSON.parse(values.get(HISTORY_KEY) ?? "null"),
      operation === "remove" ? [row] : operation === "clear" ? [] : null);
    if (operation === "reset") {
      await a.setEnabled(true);
      await b.append(bound, generation);
      assert.equal(values.get(HISTORY_KEY), "[]");
    }
  });
}

for (const boundary of ["expire", "disableTool", "renew"] as const) {
  test(`click rechecks ${boundary} with no storage event or expiry refresh`, async () => {
    const f = await browserFixture();
    const click = f.b.useEntry(f.persisted, () => assert.fail("Stale entry opened"));
    if (boundary === "renew") f.values.set(HISTORY_GENERATION_KEY, "c".repeat(32));
    else f[boundary]();
    await click;
  });
}

test("anonymous lookalike cannot authorize a reconnect", async () => {
  const { b } = await browserFixture();
  const anonymous: HistoryEntry = { ...row };
  await b.useEntry(anonymous, () => assert.fail("Anonymous history opened a device"));
});
