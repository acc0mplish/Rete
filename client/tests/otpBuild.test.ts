import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { registryEntry } from "../src/generated/moduleRegistry.ts";
import { otpBuild } from "../src/lib/otpBuild.ts";

test("unset and off OTP modes preserve builds without OTP prerequisites", () => {
  for (const mode of [undefined, "0"]) {
    assert.equal(otpBuild(mode, undefined, undefined, null, null, ["core.identity", "core.ui-shell"]), null);
    assert.equal(otpBuild(mode, undefined, "macos", "full", 60_000, []), null);

    for (const registration of ["deny", "allow", "", " "]) {
      assert.throws(() => otpBuild(mode, registration, "macos", "full", 60_000, []), Error);
    }
  }
});

test("OTP accepts both macOS profiles and both inclusive lock bounds", () => {
  for (const profile of ["full", "controller"]) {
    for (const idleMs of [1_000, 86_400_000]) {
      assert.equal(otpBuild("1", undefined, "macos", profile, idleMs, []), "deny");
      assert.equal(otpBuild("1", "deny", "macos", profile, idleMs, []), "deny");
      assert.equal(otpBuild("1", "allow", "macos", profile, idleMs, ["terminal"]), "allow");
    }
  }
});

test("OTP rejects noncanonical mode and registration values", () => {
  for (const mode of ["", " ", "2", "01", "true", " 1", "1\n", "１"]) {
    assert.throws(() => otpBuild(mode, undefined, "macos", "full", 60_000, []), Error);
  }
  for (const registration of ["", " ", "ALLOW", " allow", "deny ", "allow\n", "other"]) {
    assert.throws(() => otpBuild("1", registration, "macos", "full", 60_000, []), Error);
  }
});

test("OTP requires macOS, an eligible profile, and a whole-second lock limit", () => {
  for (const platform of [undefined, "darwin", "linux", "windows"]) {
    assert.throws(() => otpBuild("1", "allow", platform, "full", 60_000, []), Error);
  }
  for (const profile of [null, "", "agent", "relay", "web-console", "other"]) {
    assert.throws(() => otpBuild("1", "allow", "macos", profile, 60_000, []), Error);
  }
  for (const idleMs of [null, NaN, Infinity, -1_000, 0, 999, 1_000.5, 1_001, 86_401_000]) {
    assert.throws(() => otpBuild("1", "allow", "macos", "full", idleMs, []), Error);
  }
});

test("OTP requires default-enabled, free macOS identity and UI shell modules", () => {
  for (const [id, role, platformKey] of [
    ["core.identity", "Controller", "controller"],
    ["core.ui-shell", "Local", "local"],
  ] as const) {
    const entry = registryEntry(id);
    assert.equal(entry.defaultEnabled, true);
    assert.equal(entry.entitlement, null);
    assert.ok(entry.roles.includes(role));
    assert.ok(entry.platforms[platformKey].includes("Macos"));
    assert.throws(() => otpBuild("1", "allow", "macos", "full", 60_000, [id]), Error);
  }
});

test("OTP build errors omit rejected configuration values", () => {
  const raw = "private-otp-build-value";
  for (const build of [
    () => otpBuild(raw, undefined, "macos", "full", 60_000, []),
    () => otpBuild("1", raw, "macos", "full", 60_000, []),
    () => otpBuild("0", raw, "macos", "full", 60_000, []),
    () => otpBuild("1", undefined, raw, "full", 60_000, []),
    () => otpBuild("1", undefined, "macos", raw, 60_000, []),
  ]) {
    assert.throws(build, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes(raw), false);
      return true;
    });
  }
});

function assertHeadMarker(html: string, name: string, content: string | null) {
  const marker = new RegExp(name, "g");
  assert.equal([...html.matchAll(marker)].length, content === null ? 0 : 1, name);
  if (content === null) return;

  const head = html.replace(/<!--[\s\S]*?-->/g, "").match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  assert.ok(head, "built index.html has a head");
  assert.match(head[1], new RegExp(`<meta\\s+name="${name}"\\s+content="${content}"\\s*\/?>`));
}

test("Vite defines OTP policy and emits managed build markers in index.html", async (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const configFile = fileURLToPath(new URL("../vite.config.ts", import.meta.url));
  const keys = [
    "NODE_ENV",
    "TAURI_ENV_PLATFORM", "RETE_OTP_MODULE", "RETE_OTP_REGISTRATION",
    "RETE_APP_LOCK_MODULE", "RETE_APP_LOCK_IDLE_SECONDS",
    "RETE_PROFILE", "RETE_BUILD_PROFILE", "RETE_FEATURES", "RETE_EXCLUDE_MODULES",
    "RETE_TEST_NO_TERMINAL", "RETE_TEST_NO_MIC", "RETE_MANAGED_QUALITY", "RETE_WHITE_LABEL_PLAN",
  ];
  const previousEnv = keys.map((key) => [key, process.env[key]] as const);
  try {
    for (const [label, mode, registration, locked, expected] of [
      ["managed default deny", "1", undefined, true, "deny"],
      ["managed explicit deny", "1", "deny", true, "deny"],
      ["managed explicit allow", "1", "allow", true, "allow"],
      ["managed OTP off", "0", undefined, true, null],
      ["managed OTP unset", undefined, undefined, true, null],
      ["personal OTP unset", undefined, undefined, false, null],
      ["personal OTP off", "0", undefined, false, null],
    ] as const) {
      await t.test(label, async () => {
        for (const key of keys) delete process.env[key];
        process.env.TAURI_ENV_PLATFORM = "macos";
        if (mode !== undefined) process.env.RETE_OTP_MODULE = mode;
        if (registration !== undefined) process.env.RETE_OTP_REGISTRATION = registration;
        if (locked) {
          process.env.RETE_PROFILE = "controller";
          process.env.RETE_APP_LOCK_IDLE_SECONDS = "60";
        }
        let definedPolicy: unknown;
        const result = await build({
          root,
          configFile,
          configLoader: "runner",
          envFile: false,
          logLevel: "silent",
          plugins: [{
            name: "test-otp-policy-definition",
            configResolved(config) {
              definedPolicy = config.define?.__RETE_OTP_POLICY__;
            },
          }],
          build: { write: false, copyPublicDir: false, minify: false, reportCompressedSize: false },
        });
        assert.equal(definedPolicy, JSON.stringify(expected));
        const index = [result].flat()
          .flatMap((output) => "output" in output ? output.output : [])
          .find((item) => item.type === "asset" && item.fileName === "index.html");
        assert.ok(index?.type === "asset" && typeof index.source === "string", "Vite emitted index.html");
        assertHeadMarker(index.source, "rete-app-lock-ms", locked ? "60000" : null);
        assertHeadMarker(index.source, "rete-otp-policy", expected);
      });
    }
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
