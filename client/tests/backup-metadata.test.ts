import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { SavedDevice } from "../src/lib/api.ts";
import { collectBackup, parseBackup, planBackup } from "../src/lib/backup-metadata.ts";
import { MAX_DEVICES } from "../src/lib/devices.ts";

const toolbar = { autoHide: true, stats: false, encoder: true };
const keyA = "ab".repeat(32);
const keyB = "cd".repeat(32);
const keyC = "ef".repeat(32);
const localFit = { mode: "localFit" } as const;
const native = (percent: number) => ({ mode: "native" as const, percent });
const fixture = (devices: unknown = []) => ({ version: 1, toolbar: { ...toolbar }, devices });
const ref = (key: string) => createHash("sha256").update("rete.backup.device-ref.v1\0" + key).digest("hex");
const invalid = { message: "Invalid backup metadata" };

function device(hostKey: string | null, viewStyle?: SavedDevice["viewStyle"]): SavedDevice {
  return {
    hostKey, viewStyle, server: "sentinel-server", code: "987654", alias: "sentinel-alias",
    name: "sentinel-name", os: "sentinel-os", resume: [241, 242, 243], lastUsed: 998877,
    quality: null, autoPrivacy: true, autoHostMute: true, swapCtrlCommand: true,
  };
}

test("exports only toolbar booleans and domain-separated view rows", async () => {
  const source = device(`  ${keyA.toUpperCase()}  `, localFit);
  Object.defineProperty(source, "quality", { get: () => assert.fail("non-view data was read") });
  const backup = await collectBackup(toolbar, [source, device(keyB, null), device(keyC, native(400))]);
  assert.deepEqual(backup, fixture([
    { ref: ref(keyA), view: -1 }, { ref: ref(keyB), view: 0 }, { ref: ref(keyC), view: 400 },
  ]));
  const json = JSON.stringify(backup);
  for (const sentinel of ["sentinel-", "987654", "241,242,243", "998877", keyA, keyB, keyC, "autoPrivacy"]) {
    assert.ok(!json.includes(sentinel));
  }
});

test("matches only unique normalized public keys and preserves live indexes", async () => {
  const backup = await collectBackup(toolbar, [
    device(keyA, localFit), device(keyB, native(150)), device(keyC),
    device("12".repeat(32), native(75)), device("34".repeat(32), native(50)),
  ]);
  const live = [
    device(null, localFit), device(keyC, native(100)), device(keyA.toUpperCase(), native(75)),
    device(keyB, native(150)), device("34".repeat(32)), device("34".repeat(32), native(125)),
  ];
  live[2].server = "different-server";
  live[2].code = "123456";
  const before = { ...toolbar, encoder: false };
  assert.deepEqual(await planBackup(backup, before, live), {
    before, after: toolbar, skipped: 2,
    changes: [{ index: 2, before: 75, after: -1 }, { index: 1, before: 100, after: 0 }],
  });
  assert.deepEqual(await collectBackup(toolbar, [device(keyA), device(keyA.toUpperCase(), native(125))]), fixture());
});

test("rejects unknown, inherited, accessor, duplicate and malformed fields", () => {
  const row = { ref: ref(keyA), view: 0 };
  let reads = 0;
  const getter = () => ++reads;
  const getterRow = Object.defineProperty({ ref: row.ref }, "view", { get: getter });
  const getterToolbar = Object.defineProperty({ ...toolbar }, "stats", { get: getter });
  const getterRows = Object.defineProperty([row], "0", { get: getter });
  const injectedRows = Object.assign([row], { toJSON: getter });
  const inheritedRows = Object.setPrototypeOf(Array(1), Object.assign(Object.create(Array.prototype), { 0: row }));
  const injected = Object.defineProperty(fixture(), Symbol("extra"), { value: true });
  for (const bad of [
    null, [], { ...fixture(), version: 2 }, { ...fixture(), extra: "" }, injected,
    { ...fixture(), toolbar: { ...toolbar, encoder: 1 } },
    { ...fixture(), toolbar: { ...toolbar, extra: false } },
    { ...fixture(), toolbar: Object.create(toolbar) }, { ...fixture(), toolbar: getterToolbar },
    fixture([row, { ...row, view: 50 }]), fixture([{ ...row, label: "secret" }]),
    fixture([{ ...row, ref: keyA.toUpperCase() }]), fixture([{ ...row, ref: "a".repeat(63) + "\n" }]),
    fixture([{ ...row, ref: "123456" }]), fixture([{ ...row, view: 125 }]),
    fixture([{ ...row, view: "50" }]), fixture([{ ...row, view: NaN }]),
    fixture([Object.create(row)]), fixture([getterRow]), fixture(getterRows),
    fixture(inheritedRows), fixture(injectedRows), fixture(Array(1)),
  ]) {
    assert.throws(() => parseBackup(bad), invalid);
  }
  assert.equal(reads, 0);
});

test("enforces the saved-device cap on parse and collection", async () => {
  const devices = Array.from({ length: MAX_DEVICES + 1 }, (_, index) => device(index.toString(16).padStart(64, "0")));
  const rows = devices.map(({ hostKey }) => ({ ref: ref(hostKey!), view: 0 }));
  assert.equal(parseBackup(fixture(rows.slice(1))).devices.length, MAX_DEVICES);
  assert.throws(() => parseBackup(fixture(rows)), invalid);
  assert.equal((await collectBackup(toolbar, devices.slice(1))).devices.length, MAX_DEVICES);
  await assert.rejects(collectBackup(toolbar, devices), invalid);
});

test("copies validated data and snapshots inputs before asynchronous hashing", async () => {
  const row = { ref: ref(keyA), view: 0 };
  const input = fixture([row]);
  const parsed = parseBackup(input);
  input.toolbar.autoHide = false;
  row.view = 150;
  assert.deepEqual(parsed, fixture([{ ref: ref(keyA), view: 0 }]));

  const prefs = { ...toolbar };
  const live = [device(keyA, native(75))];
  const collecting = collectBackup(prefs, live);
  prefs.stats = true;
  live[0].hostKey = keyB;
  live[0].viewStyle = null;
  assert.deepEqual(await collecting, fixture([{ ref: ref(keyA), view: 75 }]));

  const before = { ...toolbar };
  const snapshot = [device(null), device(keyA, native(100))];
  const planning = planBackup(parsed, before, snapshot);
  before.encoder = false;
  parsed.devices[0].view = 400;
  snapshot.reverse();
  snapshot[0].viewStyle = null;
  assert.deepEqual(await planning, {
    before: toolbar, after: toolbar, skipped: 0, changes: [{ index: 1, before: 100, after: 0 }],
  });
});
