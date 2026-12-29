import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const client = fileURLToPath(new URL("../", import.meta.url));
const script = String.raw`
import { build } from "vite";
import { resolve } from "node:path";

const fixture = process.env.RETE_TRANSITION_FIXTURE === "1";
const entry = resolve("src/modules/av1-high-entry.ts");
const input = "\0av1-high-profile";
const result = await build({
  envDir: false,
  ...(fixture ? {
    configFile: false,
    define: { 'import.meta.env.RETE_DESKTOP': 'true' },
    plugins: [{
      name: "av1-high-profile-fixture",
      resolveId(id) { if (id === "av1-high-profile") return input; },
      load(id) {
        if (id === input) {
          return 'import { loadLocalAv1HighTransition } from ' + JSON.stringify(entry) +
            '; globalThis.av1HighFixture = loadLocalAv1HighTransition;';
        }
      },
    }],
  } : {}),
  build: {
    write: false,
    target: "es2023",
    ...(fixture ? { rolldownOptions: { input: "av1-high-profile" } } : {}),
  },
  logLevel: "silent",
});
const chunks = [result].flat().flatMap(({ output }) => output)
  .filter((item) => item.type === "chunk");
console.log(JSON.stringify(chunks.flatMap((chunk) => chunk.moduleIds)
  .map((id) => id.replaceAll("\\", "/").split("?")[0])));
`;

function sources(fixture: boolean, feature: string, policy: string, synthetic: string): string[] {
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: client,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      TAURI_ENV_PLATFORM: "macos",
      RETE_TRANSITION_FIXTURE: fixture ? "1" : "0",
      VITE_RETE_COLOR_MODE: feature,
      VITE_RETE_COLOR_MODE_POLICY: policy,
      VITE_RETE_AV1_HIGH_SYNTHETIC: synthetic,
    },
    timeout: 120_000,
  }));
}

test("desktop application build drops existing color diagnostics by default", () => {
  const containsDiagnostics = (ids: string[]) =>
    ids.some((id) => id.endsWith("/src/components/ColorModeStatus.tsx"));
  assert.equal(containsDiagnostics(sources(false, "0", "allow", "0")), false);
  assert.equal(containsDiagnostics(sources(false, "1", "allow", "0")), true);
});

test("Vite emits the local transition only for the explicitly opted-in fixture", () => {
  for (const [feature, policy, synthetic, expected] of [
    ["0", "allow", "1", false],
    ["1", "deny", "1", false],
    ["1", "allow", "0", false],
    ["1", "allow", "1", true],
  ] as const) {
    const ids = sources(true, feature, policy, synthetic);
    assert.ok(ids.some((id) => id.endsWith("/src/modules/av1-high-entry.ts")));
    assert.equal(ids.some((id) => id.endsWith("/src/lib/av1-high-transition.ts")), expected);
  }
});
