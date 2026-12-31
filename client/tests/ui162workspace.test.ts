import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ManagementSession } from "../src/components/management/contracts.ts";
import { changeReport, inspectReport, type ReportObservation } from "../management/organizationReportControl/transport.ts";
import {
  canControlReports, canViewAssignedDevices, canViewOrganization, workspaceDuty,
} from "../management/workspace/duties.ts";

const build = fileURLToPath(new URL("../management/build.mjs", import.meta.url));
const revision = "a".repeat(64);
const nextRevision = "b".repeat(64);

function session(role: string, permissions: ManagementSession["permissions"], scopeRevision = revision): ManagementSession {
  return {
    organization: { id: "org-1", label: "예시 조직" },
    principal: { id: role === "admin" ? "admin-1" : "viewer-1", label: role, role },
    permissions,
    scopeRevision,
    scope: { sites: [{ id: "s1", label: "본사" }], groups: [], os: [] },
    syncedAt: "2026-01-01T00:00:00.000Z",
  };
}

const admin = session("admin", { organization: true, clients: true });
const viewer = session("viewer", { organization: false, clients: true });

test("duties are derived from the real management session and gate report control to admins", () => {
  assert.equal(workspaceDuty(admin), "admin");
  assert.equal(canControlReports(admin), true);
  assert.equal(canViewOrganization(admin), true);
  assert.equal(canViewAssignedDevices(admin), true);

  assert.equal(workspaceDuty(viewer), "devices");
  assert.equal(canControlReports(viewer), false);
  assert.equal(canViewOrganization(viewer), false);
  assert.equal(canViewAssignedDevices(viewer), true);

  const changed = session("viewer", { organization: true, clients: true });
  assert.equal(workspaceDuty(changed), "devices");
  assert.equal(canControlReports(changed), false);
  assert.equal(workspaceDuty(session("viewer", { organization: false, clients: false })), null);
});

function withFetch(t: TestContext, handler: typeof fetch) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "fetch", { value: handler, configurable: true, writable: true });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "fetch", previous);
    else Reflect.deleteProperty(globalThis, "fetch");
  });
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
}

const control = (suspended: boolean, controlRevision: string) => ({
  id: "pc_1", generation: 2, suspended, revision: controlRevision, events: [],
});
const binding = { organizationId: "org-1", deviceId: "pc_1", scopeRevision: revision };

test("report control transport uses the real management endpoints and scope revision", async t => {
  const calls: { input: string; init: RequestInit }[] = [];
  const responses = [
    json({ scopeRevision: revision, device: { id: "pc_1", reportControl: control(false, revision) } }),
    json(control(true, nextRevision)),
  ];
  withFetch(t, async (input, init) => {
    calls.push({ input: String(input), init: init ?? {} });
    return responses.shift()!;
  });

  const observed = await inspectReport(binding);
  assert.deepEqual(observed, { ...binding, generation: 2, suspended: false, revision });
  const inspectCall = calls[0]!;
  assert.equal(inspectCall.input, "/api/management/clients/pc_1");
  assert.equal(inspectCall.init.method, "GET");
  assert.equal(inspectCall.init.cache, "no-store");
  assert.equal(inspectCall.init.credentials, "same-origin");
  assert.equal(inspectCall.init.redirect, "error");
  assert.equal(new Headers(inspectCall.init.headers).get("X-Rete-Scope-Revision"), revision);

  const changed = await changeReport("suspend", observed);
  assert.deepEqual(changed, { ...binding, generation: 2, suspended: true, revision: nextRevision });
  const changeCall = calls[1]!;
  assert.equal(changeCall.input, "/api/management/report-controls/pc_1");
  assert.equal(changeCall.init.method, "POST");
  assert.equal(new Headers(changeCall.init.headers).get("X-Rete-Scope-Revision"), revision);
  assert.equal(new Headers(changeCall.init.headers).get("Content-Type"), "application/json");
  assert.deepEqual(JSON.parse(String(changeCall.init.body)), { action: "suspend", revision });
});

test("report control rejects mismatched scope revisions and preserves access errors", async t => {
  withFetch(t, async () => json({
    scopeRevision: nextRevision,
    device: { id: "pc_1", reportControl: control(false, revision) },
  }));
  await assert.rejects(inspectReport(binding), { status: 409 });

  withFetch(t, async () => json({ error: "forbidden" }, 403));
  await assert.rejects(inspectReport(binding), { status: 403 });

  const prior: ReportObservation = { ...binding, generation: 2, suspended: false, revision };
  withFetch(t, async () => json(control(false, nextRevision)));
  await assert.rejects(changeReport("suspend", prior), { status: 409 });
});

function bundle(env: NodeJS.ProcessEnv): string {
  const output = mkdtempSync(join(tmpdir(), "rete-ui162-"));
  try {
    execFileSync(process.execPath, [build, output], { env, stdio: "pipe" });
    return readdirSync(output, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".js"))
      .map(file => readFileSync(join(output, file), "utf8")).join("\n");
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

test("production management build includes the real workspace only when opted in", () => {
  const base: NodeJS.ProcessEnv = { ...process.env };
  delete base.RETE_MANAGEMENT_SOFTWARE_PROFILE;
  delete base.RETE_MANAGEMENT_RECOVERY;
  delete base.RETE_MANAGEMENT_ORGANIZATION_WORKSPACE;

  const off = bundle(base);
  assert.ok(off.includes("nav-clients"));
  for (const marker of ["workspace-live", "org-report-review", "/synthetic/organization"]) {
    assert.equal(off.includes(marker), false, marker);
  }

  const on = bundle({ ...base, RETE_MANAGEMENT_ORGANIZATION_WORKSPACE: "1" });
  for (const marker of ["workspace-live", "workspace-ready", "org-report-review", "/api/management", "/auth/login"]) {
    assert.ok(on.includes(marker), marker);
  }
  assert.equal(on.includes("/synthetic/organization"), false);
});
