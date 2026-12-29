import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareSupportRecheck as compare, createSyntheticSupportDispatch, type SyntheticSupportCheck,
} from "../../management/supportRecheck.ts";
import type { DeviceRecord } from "../../src/components/management/contracts.ts";

const receivedAt = "2026-12-30T00:00:00.000Z";
const compareSupportRecheck = (before: DeviceRecord, current: DeviceRecord, now = Date.parse(receivedAt) + 60_000) =>
  compare(before, current, now);
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "device-1", site: { id: "site-1", label: "Site" }, name: "Device", alias: null,
  group: null, owner: null, os: "windows", version: "1", lastReportAt: receivedAt, reportState: "normal",
  collectionOutage: null, enrollment: { generation: 3, events: [] },
  capabilities: [], profile: missing, lastError: missing, history: missing,
};

test("compares installation and login only against the same registration", () => {
  const windows = {
    receivedAt, arch: "x64", requiredMiB: 256, space: "enough",
    install: "system", service: "running", session: "active", tray: "running",
  } as const;
  const before = { ...device, preflight: windows };
  const nextReceipt = "2026-12-30T00:01:00.000Z";
  const current = {
    ...device, lastReportAt: nextReceipt,
    preflight: {
      ...windows, receivedAt: nextReceipt, install: "user", service: "not-applicable", session: "signed-out",
    } as const,
  };
  const result = compareSupportRecheck(before, current);
  assert.equal(result.kind, "checked");
  assert.deepEqual(result.kind === "checked" && result.fields.filter(field => field.before !== field.after), [
    { label: "설치 범위", before: "시스템 설치", after: "사용자별 설치" },
    { label: "Windows 서비스", before: "실행 중", after: "해당 없음" },
    { label: "사용자 로그인 또는 그래픽 세션", before: "로그인 중", after: "로그인한 사용자 없음" },
  ]);
  assert.ok(result.kind === "checked" && result.steps.some(step => step.includes("로그인")));
  assert.equal(compareSupportRecheck(before, { ...current, enrollment: { generation: 4, events: [] } }).kind,
    "binding-changed");
  assert.equal(compareSupportRecheck(current, before).kind, "report-regressed");
});

test("reports outage recovery and ignores platform evidence from an older receipt", () => {
  const before: DeviceRecord = {
    ...device, collectionOutage: { site: device.site, lastConfirmedAt: receivedAt },
  };
  const outage = compareSupportRecheck(device, before);
  assert.equal(outage.kind, "checked");
  assert.ok(outage.kind === "checked" && outage.steps.some(step => step.includes("수집 장애")));

  const recovered = compareSupportRecheck(before, {
    ...device, lastReportAt: "2026-12-30T00:01:00.000Z",
    preflight: {
      receivedAt, arch: "x64", requiredMiB: 256, space: "enough",
      install: "system", service: "running", session: "active", tray: "running",
    },
  });
  assert.equal(recovered.kind, "checked");
  assert.deepEqual(recovered.kind === "checked" && recovered.fields.find(field => field.label === "보고 상태"),
    { label: "보고 상태", before: "수집 장애", after: "보고 정상" });
  assert.equal(recovered.kind === "checked" && recovered.fields.find(field => field.label === "설치 범위")?.after,
    "미확인");
});

const initial: SyntheticSupportCheck = {
  organization: "org-1", device: "device-1", generation: 3, context: {}, report: "42", policyRevision: "policy-2",
  evidence: {
    permission: "allowed", report: "fresh", platform: "supported", installation: "supported",
    session: "active", lock: "unlocked", policy: "allow", approval: "approved",
  },
};

test("synthetic dispatch checks fresh permission before calling back once and rejects concurrent duplicates", async () => {
  let finish!: (current: SyntheticSupportCheck) => void;
  const latest = new Promise<SyntheticSupportCheck>(resolve => { finish = resolve; });
  const run = createSyntheticSupportDispatch(initial, () => latest, () => initial.context);
  let calls = 0;
  const dispatch = () => { calls += 1; };
  const pending = run(dispatch);
  assert.equal(await run(dispatch), "duplicate");
  assert.equal(calls, 0, "must wait for the final inventory result");
  finish({ ...initial });
  assert.equal(await pending, "dispatched");
  assert.equal(await run(dispatch), "duplicate");
  assert.equal(calls, 1);
});

test("synthetic dispatch blocks absent permission before reading and revoked permission at the last check", async () => {
  const forbidden = { ...initial, evidence: { ...initial.evidence, permission: "denied" } } as const;
  const dispatch = () => assert.fail("blocked request dispatched");
  const deniedAtStart = createSyntheticSupportDispatch(forbidden, async () => {
    assert.fail("initial permission must be checked before reading");
  }, () => initial.context);
  assert.equal(await deniedAtStart(dispatch), "blocked");

  const deniedAtFinish = createSyntheticSupportDispatch(initial, async () => forbidden, () => initial.context);
  assert.equal(await deniedAtFinish(dispatch), "blocked");
});

test("synthetic dispatch discards delayed results across logout, selection change and reselection", async () => {
  for (const [event, changed] of [["logout", null], ["selection change", {}], ["reselection", {}]] as const) {
    let current: object | null = initial.context;
    let finish!: (value: SyntheticSupportCheck) => void;
    const latest = new Promise<SyntheticSupportCheck>(resolve => { finish = resolve; });
    const run = createSyntheticSupportDispatch(initial, () => latest, () => current);
    const pending = run(() => assert.fail(event));
    current = changed;
    finish(initial);
    assert.equal(await pending, "invalidated", event);
  }
});

test("synthetic dispatch requires the same organization, registration and unchanged policy at the final read", async () => {
  const cases = [
    ["organization", { ...initial, organization: "org-2" }, "invalidated"],
    ["device", { ...initial, device: "device-2" }, "invalidated"],
    ["re-registration", { ...initial, generation: 4 }, "invalidated"],
    ["policy revision", { ...initial, policyRevision: "policy-3" }, "changed"],
    ["report", { ...initial, report: "43" }, "changed"],
    ["unknown policy", { ...initial, evidence: { ...initial.evidence, policy: "unknown" } }, "blocked"],
    ["unknown lock", { ...initial, evidence: { ...initial.evidence, lock: "unknown" } }, "blocked"],
    ["portal approval lost", { ...initial, evidence: { ...initial.evidence, approval: "required" } }, "blocked"],
    ["unavailable", null, "unavailable"],
  ] as const;
  for (const [label, latest, expected] of cases) {
    const run = createSyntheticSupportDispatch(initial, async () => latest, () => initial.context);
    assert.equal(await run(() => assert.fail(label)), expected, label);
  }
});

test("same receipt with conflicting platform, policy or sequence has no projection", () => {
  const preflight = {
    receivedAt, arch: "x64", requiredMiB: 256, space: "enough",
    install: "system", service: "running", session: "active", tray: "running",
  } as const;
  const terminal = { receivedAt, version: 2, local: "allow", effective: "allow" } as const;
  const recent = { receivedAt, sequence: 12, os: "windows", version: "1" } as const;
  const baseline = { ...device, preflight, recentReports: [recent],
    policyEvidence: { terminal, "clipboard.text-image": null } };
  for (const current of [
    { ...baseline, preflight: { ...preflight, session: "signed-out" } as const },
    { ...baseline, recentReports: [{ ...recent, sequence: 13 }] },
    { ...baseline, policyEvidence: { ...baseline.policyEvidence, terminal: { ...terminal, effective: "deny" } as const } },
  ]) {
    assert.deepEqual(compareSupportRecheck(baseline, current), { kind: "report-conflict" });
  }
  assert.equal(compareSupportRecheck(baseline, {
    ...baseline, reportControl: { id: "different-id", generation: 3, suspended: false, revision: "", events: [] },
  }).kind, "binding-changed");
});

test("projection keeps unavailable support facts unknown and masks stale or withdrawn policy", () => {
  const terminal = { receivedAt, version: 42, local: "allow", effective: "allow" } as const;
  const baseline: DeviceRecord = { ...device, policyEvidence: { terminal, "clipboard.text-image": null } };
  const now = Date.parse(receivedAt);
  const fresh = compareSupportRecheck(baseline, baseline, now);
  if (fresh.kind !== "checked") assert.fail(fresh.kind);
  assert.ok(fresh.fields.some(field => field.label === "터미널 정책 보고" && field.after.startsWith("v42")));
  for (const current of [device, { ...baseline, reportState: "delayed" } as const, baseline]) {
    const result = compareSupportRecheck(baseline, current, current === baseline ? now - 1 : now);
    if (result.kind !== "checked") assert.fail(result.kind);
    for (const label of ["현재 화면 잠금", "원격 접속 정책", "현장 승인", "터미널 정책 보고"]) {
      assert.deepEqual(result.fields.find(field => field.label === label), { label, before: "미확인", after: "미확인" });
    }
    assert.ok(result.steps.length > 0);
  }
});
