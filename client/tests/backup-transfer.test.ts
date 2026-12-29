import assert from "node:assert/strict";
import { test } from "node:test";
import type { SavedDevice } from "../src/lib/api.ts";
import { backupScope, patchedBackupDevice, sameBackupRows, validBackupPassphrase } from "../src/lib/backup-transfer.ts";
import { restoreDevice } from "../src/lib/devices.ts";

function device(code: string, lastUsed: number): SavedDevice {
  return { server: "example.invalid", code, lastUsed, alias: null, name: "Synthetic device", os: "",
    resume: [7, 8], quality: null, hostKey: "a".repeat(64) };
}

test("backup passphrase uses UTF-16 units and rejects unpaired surrogates", () => {
  assert.equal(validBackupPassphrase("😀".repeat(6)), true);
  assert.equal(validBackupPassphrase(" ".repeat(12)), true);
  assert.equal(validBackupPassphrase("a".repeat(11)), false);
  assert.equal(validBackupPassphrase("a".repeat(256)), true);
  assert.equal(validBackupPassphrase("a".repeat(257)), false);
  assert.equal(validBackupPassphrase("a".repeat(12) + "\ud800"), false);
  assert.equal(validBackupPassphrase("\udc00" + "a".repeat(12)), false);
});

test("device replacement changes only viewStyle and keeps the live order", () => {
  const first = device("100000", 10);
  const selected = device("200000", 5);
  const change = { index: 1, before: 0, after: -1 };
  const patched = patchedBackupDevice([first, selected], change);
  assert.ok(patched);
  assert.deepEqual(patched, { ...selected, viewStyle: { mode: "localFit" } });
  assert.equal(patched.resume, selected.resume);
  assert.deepEqual(restoreDevice([first, selected], patched), [first, patched]);
  assert.deepEqual(patchedBackupDevice([first, patched], { index: 1, before: -1, after: 0 }),
    { ...selected, viewStyle: null });
  assert.equal(patchedBackupDevice([first, patched], change), null);
});

test("device replacement rejects duplicate identities, ties that would move rows, and unsorted snapshots", () => {
  const first = device("100000", 10);
  const tied = device("200000", 10);
  const change = { index: 1, before: 0, after: 150 };
  assert.equal(patchedBackupDevice([first, { ...first, lastUsed: 1 }], change), null);
  assert.equal(patchedBackupDevice([first, tied], change), null);
  assert.equal(patchedBackupDevice([device("100000", 5), tied], change), null);
  assert.ok(patchedBackupDevice([first, tied], { ...change, index: 0 }));
});

test("row snapshot matching detects replacements, removals, and reordered rows", () => {
  const first = device("100000", 10);
  const second = device("200000", 5);
  assert.equal(sameBackupRows([first, second], [first, second]), true);
  assert.equal(sameBackupRows([first, second], [second, first]), false);
  assert.equal(sameBackupRows([first, second], [first, { ...second }]), false);
  assert.equal(sameBackupRows([first, second], [first]), false);
});

test("backup approval binds the app, relay, and each live connection independently of device rows", () => {
  const desktop = { id: "s", kind: "desktop", sid: 7, state: "live", mode: "desktop", qualityConnection: 1,
    viewOnlyLocked: false, viewOnlyPending: false, appState: "active" };
  const terminal = { id: "t", kind: "terminal", sid: 8, state: "live", number: 3 };
  const relay = { server: "relay.invalid", link: {}, fingerprint: "", status: { state: "connected" } };
  const state = {
    app: { brandId: null }, servers: [relay], selectedServer: relay.server, sessions: [desktop, terminal],
  } as unknown as Parameters<typeof backupScope>[0];
  const matches = backupScope(state);
  assert.ok(matches(state));
  assert.equal(matches({ ...state, app: null }), false);
  assert.equal(matches({ ...state, app: { ...state.app! } }), false);
  assert.equal(matches({ ...state, selectedServer: "other.invalid" }), false);
  assert.equal(matches({ ...state, sessions: state.sessions.slice(1) }), false);
  terminal.sid++;
  assert.equal(matches(state), false);
  terminal.sid--;
  desktop.qualityConnection++;
  assert.equal(matches(state), false);
  desktop.qualityConnection--;
  desktop.mode = "viewOnly";
  assert.equal(matches(state), false);
  const viewing = backupScope(state);
  desktop.viewOnlyLocked = true;
  assert.equal(viewing(state), false);
  desktop.viewOnlyLocked = false;
  desktop.viewOnlyPending = true;
  assert.equal(viewing(state), false);
  desktop.viewOnlyPending = false;
  desktop.mode = "application";
  const application = backupScope(state);
  desktop.appState = "locked";
  assert.equal(application(state), false);
  desktop.appState = "active";
  desktop.mode = "desktop";
  assert.ok(matches(state));
  relay.link = {};
  assert.equal(matches(state), false);
});
