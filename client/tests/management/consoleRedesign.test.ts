import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const build = fileURLToPath(new URL("../../management/build.mjs", import.meta.url));

const NEW_ROUTES = [
  "#/console/devices",
  "#/console/rooms",
  "#/console/monitoring",
] as const;

function bundle(redesign: boolean, workspace: boolean): string {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.RETE_MANAGEMENT_SOFTWARE_PROFILE;
  delete env.RETE_MANAGEMENT_RECOVERY;
  delete env.RETE_MANAGEMENT_ORGANIZATION_WORKSPACE;
  delete env.VITE_RETE_REDESIGN;
  if (redesign) env.VITE_RETE_REDESIGN = "1";
  if (workspace) env.RETE_MANAGEMENT_ORGANIZATION_WORKSPACE = "1";

  const output = mkdtempSync(join(tmpdir(), "rete-console-redesign-"));
  try {
    execFileSync(process.execPath, [build, output], { env, stdio: "pipe" });
    return readdirSync(output, { recursive: true, encoding: "utf8" })
      .filter(file => file.endsWith(".js"))
      .map(file => readFileSync(join(output, file), "utf8"))
      .join("\n");
  } finally {
    rmSync(output, { recursive: true, force: true });
  }
}

function expectMarkers(js: string, markers: readonly string[]): void {
  // Guard against an empty or partial bundle before asserting either presence or absence.
  assert.ok(js.includes("/auth/login"), "management entry marker");
  for (const marker of markers) assert.ok(js.includes(marker), marker);
}

function expectAbsent(js: string, markers: readonly string[]): void {
  for (const marker of markers) assert.equal(js.includes(marker), false, marker);
}

test("production management build with both flags off keeps the legacy shell and workspace code out", () => {
  const js = bundle(false, false);
  expectMarkers(js, ["nav-clients"]);
  expectAbsent(js, [
    "workspace-live",
    "org-report-review",
    "/synthetic/organization",
    ...NEW_ROUTES,
  ]);
});

test("redesign without the organization workspace keeps the legacy shell and excludes the new console", () => {
  const js = bundle(true, false);
  expectMarkers(js, ["nav-clients"]);
  expectAbsent(js, [
    "workspace-live",
    "org-report-review",
    "/synthetic/organization",
    ...NEW_ROUTES,
  ]);
});

test("workspace without redesign keeps the legacy live workspace and excludes the new console", () => {
  const js = bundle(false, true);
  expectMarkers(js, [
    "workspace-live",
    "workspace-ready",
    "org-report-review",
    "support-tickets",
    "team-directory",
    "rm-monitoring",
    "live-rooms",
  ]);
  expectAbsent(js, ["/synthetic/organization", ...NEW_ROUTES]);
});

test("both flags render the new console through LiveOrganizationWorkspace with existing features and routes", () => {
  const js = bundle(true, true);
  expectMarkers(js, [
    "rete-portal",
    "nav-clients",
    "org-report-review",
    "team-directory",
    "rm-monitoring",
    "support-tickets",
    "live-rooms",
    ...NEW_ROUTES,
  ]);
  expectAbsent(js, ["/synthetic/organization"]);
});
