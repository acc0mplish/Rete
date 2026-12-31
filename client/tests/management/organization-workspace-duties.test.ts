import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamCommand } from "../../management/organizationTeam/model.ts";
import { createWorkspaceAccess } from "../../management/workspace/access.ts";
import type { WorkspaceDuty } from "../../management/workspace/synthetic-duties.ts";

const revision = "0123456789abcdef0123456789abcdef";
const principalIds = { admin: "admin", roster: "roster-admin", devices: "device-reader" } as const;
type DutyName = WorkspaceDuty["duty"];
const caller = () => new AbortController().signal;
const command: TeamCommand = { organizationId: "synthetic-org", principalId: "roster-admin", scopeRevision: revision,
  version: "v1", memberId: "m1", action: "edit", alias: null };

function duty(name: DutyName, directorySyncedAt = Date.now()): WorkspaceDuty {
  return { organizationId: "synthetic-org", principalId: principalIds[name], scopeRevision: revision,
    duty: name, directorySyncedAt };
}

function snapshots(name: DutyName) {
  const checkedAt = Date.now(), identity = {
    organizationId: "synthetic-org", principalId: principalIds[name], scopeRevision: revision,
    checkedAt, directorySyncedAt: checkedAt,
  };
  return {
    team: { ...identity, version: "v1", canAssign: true, canEdit: true, teams: [], rows: [] },
    device: { ...identity, canExport: name === "admin", rows: [] },
  };
}

test("admin duty preserves both panels, permissions and legacy three-argument callers", async () => {
  const { team, device } = snapshots("admin");
  let teamCalls = 0, deviceCalls = 0;
  const access = createWorkspaceAccess(
    { load: async () => { teamCalls++; return team; }, save: async () => { teamCalls++; return team; } },
    { request: async () => { deviceCalls++; return device; } }, () => {}, duty("admin"));
  const workspace = await access.open();
  assert.equal(workspace.duty, "admin");
  assert.equal(workspace.session.principal.id, "admin");
  assert.equal(workspace.session.principal.label, "합성 관리자");
  assert.deepEqual(await workspace.devices.request({ action: "list", query: "" }, caller()), device);
  assert.deepEqual([teamCalls, deviceCalls], [1, 2]);
  const legacyTeam = { ...team, scopeRevision: "first" }, legacyDevice = { ...device, scopeRevision: "first" };
  const legacy = await createWorkspaceAccess({ load: async () => legacyTeam, save: async () => legacyTeam },
    { request: async () => legacyDevice }, () => {}).open();
  assert.equal(legacy.duty, "admin");
});

test("roster duty loads only teams and never calls devices, including disabled wrappers", async () => {
  const { team, device } = snapshots("roster");
  let teamCalls = 0, deviceCalls = 0;
  const access = createWorkspaceAccess(
    { load: async () => { teamCalls++; return team; }, save: async () => { teamCalls++; return team; } },
    { request: async () => { deviceCalls++; return device; } }, () => {}, duty("roster"));
  const workspace = await access.open();
  assert.equal(workspace.duty, "roster");
  assert.equal(workspace.session.principal.id, "roster-admin");
  assert.equal(workspace.session.principal.label, "합성 부서 관리자");
  assert.deepEqual([teamCalls, deviceCalls], [1, 0]);
  assert.deepEqual(await workspace.teams.load(caller()), team);
  await assert.rejects(workspace.devices.request({ action: "list", query: "" }, caller()), { status: 403 });
  assert.deepEqual([teamCalls, deviceCalls], [2, 0]);
});

test("devices duty loads only devices, blocks export and never touches team transport", async () => {
  const { team, device } = snapshots("devices");
  let deviceCalls = 0, seen: unknown;
  const access = createWorkspaceAccess(
    { load: async () => { throw new Error("unexpected team load"); }, save: async () => team },
    { request: async request => { deviceCalls++; seen = request; return device; } }, () => {}, duty("devices"));
  const workspace = await access.open();
  assert.equal(workspace.duty, "devices");
  assert.equal(workspace.session.principal.id, "device-reader");
  assert.equal(workspace.session.principal.label, "합성 기기 담당자");
  assert.deepEqual(seen, { action: "list", query: "" });
  assert.equal(deviceCalls, 1);
  await assert.rejects(workspace.devices.request({ action: "export" }, caller()), { status: 403 });
  assert.equal(deviceCalls, 1);
  for (const wrapper of ["load", "save"] as const) {
    let teamCalls = 0;
    const fresh = createWorkspaceAccess(
      { load: async () => { teamCalls++; return team; }, save: async () => { teamCalls++; return team; } },
      { request: async () => device }, () => {}, duty("devices"));
    const opened = await fresh.open();
    await assert.rejects(wrapper === "load" ? opened.teams.load(caller()) : opened.teams.save(command, caller()), { status: 403 });
    assert.equal(teamCalls, 0);
  }
});

test("mismatched principals fail closed before opening and on renewal", async () => {
  let ended = 0, teamCalls = 0, deviceCalls = 0;
  const badDuty = createWorkspaceAccess(
    { load: async () => { teamCalls++; return snapshots("roster").team; }, save: async () => null },
    { request: async () => { deviceCalls++; return snapshots("roster").device; } },
    () => { ended++; }, { ...duty("roster"), principalId: "admin" });
  await assert.rejects(badDuty.open(), { status: 409 });
  assert.deepEqual([teamCalls, deviceCalls, ended], [0, 0, 1]);
  for (const devices of [false, true] as const) {
    const name = devices ? "devices" : "roster";
    const data = snapshots(name);
    const access = createWorkspaceAccess(
      { load: async () => devices ? data.team : { ...data.team, principalId: "admin" }, save: async () => null },
      { request: async () => devices ? { ...data.device, principalId: "roster-admin" } : data.device }, () => { ended++; }, duty(name));
    await assert.rejects(access.open(), { status: 409 });
  }
  assert.equal(ended, 3);
  const roster = snapshots("roster");
  let loads = 0;
  const renewal = createWorkspaceAccess(
    { load: async () => (++loads === 1 ? roster.team : { ...roster.team, principalId: "admin" }), save: async () => null },
    { request: async () => roster.device }, () => { ended++; }, duty("roster"));
  const workspace = await renewal.open();
  await assert.rejects(workspace.teams.load(caller()), { status: 409 });
  assert.equal(ended, 4);
});

test("stale duty clock fails closed before transport and duty deadline cannot be renewed", async t => {
  let clock = 1_800_000_000_000, ended = 0, calls = 0;
  t.mock.method(Date, "now", () => clock);
  const stale = createWorkspaceAccess(
    { load: async () => { calls++; }, save: async () => { calls++; } },
    { request: async () => { calls++; } }, () => { ended++; }, duty("roster", clock - 300_001));
  await assert.rejects(stale.open(), { status: 410 });
  assert.deepEqual([calls, ended], [0, 1]);
  const { team, device } = snapshots("roster");
  let teamCalls = 0;
  const access = createWorkspaceAccess(
    { load: async () => { teamCalls++; return team; }, save: async () => team },
    { request: async () => device }, () => { ended++; }, duty("roster", clock - 60_000));
  const workspace = await access.open();
  assert.equal(access.checkExpiry(), 240_000);
  clock += 239_999;
  await workspace.teams.load(caller());
  assert.equal(teamCalls, 2);
  clock += 1;
  assert.equal(access.checkExpiry(), 0);
  assert.equal(ended, 2);
  await assert.rejects(workspace.teams.load(caller()), { name: "AbortError" });
  assert.equal(teamCalls, 2);
});

test("canExport=true in a device-reader payload fails closed at open and on renewal", async () => {
  const { device } = snapshots("devices");
  let calls = 0, ended = 0;
  const startup = createWorkspaceAccess(
    { load: async () => null, save: async () => null },
    { request: async () => { calls++; return { ...device, canExport: true }; } },
    () => { ended++; }, duty("devices"));
  await assert.rejects(startup.open(), { status: 409 });
  assert.deepEqual([calls, ended], [1, 1]);
  const renewal = createWorkspaceAccess(
    { load: async () => null, save: async () => null },
    { request: async () => { calls++; return calls === 2 ? device : { ...device, canExport: true }; } },
    () => { ended++; }, duty("devices"));
  const workspace = await renewal.open();
  await assert.rejects(workspace.devices.request({ action: "list", query: "" }, caller()), { status: 409 });
  assert.deepEqual([calls, ended], [3, 2]);
});

test("end during startup discards a late response and reports ending once", async () => {
  const { team, device } = snapshots("admin");
  const teamPending = Promise.withResolvers<unknown>();
  let teamCalls = 0, deviceCalls = 0, ended = 0;
  const access = createWorkspaceAccess(
    { load: async () => { teamCalls++; return teamPending.promise; }, save: async () => team },
    { request: async () => { deviceCalls++; return device; } }, () => { ended++; }, duty("admin"));
  const opening = access.open();
  access.end(); teamPending.resolve(team);
  await assert.rejects(opening, { name: "AbortError" });
  assert.deepEqual([teamCalls, deviceCalls, ended], [1, 1, 1]);
});

test("older directory snapshot shortens the deadline once and notifies synchronously", async t => {
  let clock = 1_800_000_000_000, ended = 0, teamCalls = 0, deviceCalls = 0;
  let shortened = 0, observed = -1;
  t.mock.method(Date, "now", () => clock);
  const { team, device } = snapshots("admin");
  let teamSnapshot = team;
  const access = createWorkspaceAccess(
    { load: async () => { teamCalls++; return teamSnapshot; }, save: async () => { teamCalls++; return teamSnapshot; } },
    { request: async () => { deviceCalls++; return device; } },
    () => { ended++; }, duty("admin"),
    () => { shortened++; observed = access.checkExpiry(); });
  const workspace = await access.open();
  assert.deepEqual([shortened, access.checkExpiry()], [0, 300_000]);
  teamSnapshot = { ...team, directorySyncedAt: clock - 299_000 };
  await workspace.teams.load(caller());
  assert.deepEqual([shortened, observed, access.checkExpiry()], [1, 1_000, 1_000]);
  teamSnapshot = team;
  await workspace.teams.load(caller());
  assert.deepEqual([shortened, access.checkExpiry(), teamCalls], [1, 1_000, 3]);
  clock += 999;
  assert.deepEqual([access.checkExpiry(), ended], [1, 0]);
  clock += 1;
  assert.deepEqual([access.checkExpiry(), ended], [0, 1]);
  await assert.rejects(workspace.teams.load(caller()), { name: "AbortError" });
  await assert.rejects(workspace.devices.request({ action: "list", query: "" }, caller()), { name: "AbortError" });
  assert.deepEqual([teamCalls, deviceCalls, ended], [3, 1, 1]);
});

test("caller abort drops a late panel result and end fences pending and later calls", async () => {
  const { team, device } = snapshots("devices");
  let calls = 0, ended = 0, late = Promise.withResolvers<unknown>(), transportSignal: AbortSignal | undefined;
  const access = createWorkspaceAccess(
    { load: async () => team, save: async () => team },
    { request: async (_request, signal) => {
      if (++calls === 1) return device;
      transportSignal = signal; return late.promise;
    } }, () => { ended++; }, duty("devices"));
  const workspace = await access.open();
  const abort = new AbortController();
  const aborted = workspace.devices.request({ action: "list", query: "a" }, abort.signal);
  abort.abort(); late.resolve(device);
  await assert.rejects(aborted, { name: "AbortError" });
  assert.deepEqual([calls, ended], [2, 0]);
  late = Promise.withResolvers<unknown>();
  const pending = workspace.devices.request({ action: "list", query: "b" }, caller());
  workspace.end(); assert.equal(transportSignal?.aborted, true);
  late.resolve(device); await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual([calls, ended], [3, 1]);
  await assert.rejects(workspace.devices.request({ action: "list", query: "c" }, caller()), { name: "AbortError" });
  assert.equal(calls, 3);
});
