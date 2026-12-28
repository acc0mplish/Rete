import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { appLockLimit, validateAppLockCandidate } from "../src/lib/appLockBuild.ts";

test("an unset lock limit leaves unsupported builds disabled", () => {
  assert.equal(appLockLimit(undefined, undefined, null, ["core.ui-shell"]), null);
  assert.equal(appLockLimit(undefined, "macos", "full", []), null);
});

test("supported macOS profiles convert both inclusive bounds to milliseconds", () => {
  for (const profile of ["full", "controller"]) {
    assert.equal(appLockLimit("1", "macos", profile, []), 1_000);
    assert.equal(appLockLimit("86400", "macos", profile, []), 86_400_000);
    assert.equal(appLockLimit("60", "macos", profile, ["core.agent"]), 60_000);
  }
});

test("configured limits require macOS, a supported profile, and the UI shell", () => {
  for (const platform of [undefined, "linux", "windows", "darwin"]) {
    assert.throws(() => appLockLimit("60", platform, "full", []), Error);
  }
  for (const profile of [null, "agent", "other"]) {
    assert.throws(() => appLockLimit("60", "macos", profile, []), Error);
  }
  assert.throws(() => appLockLimit("60", "macos", "full", ["core.ui-shell"]), Error);
});

test("configured limits reject values outside canonical ASCII decimal seconds", () => {
  for (const raw of [
    "", "0", "86401", "9999999999999999999999", "01", "-1", "+1", "1.0", "1e2",
    "0x10", " 1", "1 ", "1\n", "１", "١",
  ]) {
    assert.throws(() => appLockLimit(raw, "macos", "full", []), Error, JSON.stringify(raw));
  }
});

test("build errors omit the rejected configuration value", () => {
  const raw = "private-app-lock-value";
  assert.throws(() => appLockLimit(raw, "macos", "full", []), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message.includes(raw), false);
    return true;
  });
});

test("module selection preserves legacy activation and requires a limit only when enabled", () => {
  assert.equal(appLockLimit(undefined, undefined, null, [], "0"), null);
  assert.throws(() => appLockLimit("60", "macos", "full", [], "0"), Error);
  assert.throws(() => appLockLimit(undefined, "macos", "full", [], "1"), Error);

  for (const mode of [undefined, "1"]) {
    for (const profile of ["full", "controller"]) {
      assert.equal(appLockLimit("1", "macos", profile, [], mode), 1_000);
      assert.equal(appLockLimit("86400", "macos", profile, [], mode), 86_400_000);
    }
  }

  for (const raw of ["0", "86401"]) {
    assert.throws(() => appLockLimit(raw, "macos", "full", [], "1"), Error);
  }
  assert.throws(() => appLockLimit("60", "linux", "full", [], "1"), Error);
  assert.throws(() => appLockLimit("60", "macos", "agent", [], "1"), Error);
  assert.throws(() => appLockLimit("60", "macos", "full", ["core.ui-shell"], "1"), Error);
});

test("module selection rejects noncanonical options even without a lock limit", () => {
  for (const mode of ["", "2", "01", "true", " 0", "1\n", "１", "private-module-option"]) {
    for (const raw of [undefined, "60"]) {
      assert.throws(() => appLockLimit(raw, "macos", "full", [], mode), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes("private-module-option"), false);
        return true;
      }, JSON.stringify(mode));
    }
  }
});

test("the real lock candidate passes validation and each required field is checked", () => {
  const seed = JSON.parse(readFileSync(
    new URL("../../crates/rete-module/seeds/ux-candidates.json", import.meta.url),
    "utf8",
  ));
  assert.doesNotThrow(() => validateAppLockCandidate(seed));

  const index = seed.candidates.findIndex((row: { github: number }) => row.github === 141);
  assert.ok(index >= 0);
  const row = seed.candidates[index];
  const candidate = row.module;
  const dependency = candidate.depends_on.find((entry: { module: string }) => entry.module === "core.ui-shell");
  assert.ok(dependency);
  const replaceCandidate = (fields: Record<string, unknown>) => ({
    ...row,
    module: { ...candidate, ...fields },
  });
  const replaceDependency = (fields: Record<string, unknown>) => replaceCandidate({
    depends_on: candidate.depends_on.map((entry: unknown) => (
      entry === dependency ? { ...dependency, ...fields } : entry
    )),
  });

  assert.throws(() => validateAppLockCandidate({ ...seed, schema_version: 2 }), Error);
  assert.throws(() => validateAppLockCandidate({
    ...seed,
    candidates: seed.candidates.filter((_: unknown, position: number) => position !== index),
  }), Error, "missing candidate");

  for (const [name, changedRow] of Object.entries({
    github: { ...row, github: 0 },
    id: replaceCandidate({ id: "private-candidate-id" }),
    status: { ...row, status: "active" },
    tier: { ...row, tier: "paid" },
    schema: replaceCandidate({ schema_version: 2 }),
    kind: replaceCandidate({ kind: "Core" }),
    default: replaceCandidate({ default_enabled: true }),
    entitlement: replaceCandidate({ entitlement: "paid" }),
    roles: replaceCandidate({ roles: ["Local", "Agent"] }),
    platform: replaceCandidate({ platforms: { ...candidate.platforms, local: ["Web"] } }),
    dependency: replaceDependency({ module: "core.agent" }),
    sourceRole: replaceDependency({ for_role: "Agent" }),
    targetRole: replaceDependency({ target_role: "Agent" }),
    buildRole: replaceDependency({ build_when: { ...dependency.build_when, for_role: "Agent" } }),
    buildPlatform: replaceDependency({ build_when: { ...dependency.build_when, platforms: ["Web"] } }),
  })) {
    assert.throws(() => validateAppLockCandidate({
      ...seed,
      candidates: seed.candidates.map((original: unknown, position: number) => (
        position === index ? changedRow : original
      )),
    }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.includes("private-candidate-id"), false);
      return true;
    }, name);
  }

  for (const duplicate of [row, { ...row, github: 0 }, replaceCandidate({ id: "other" })]) {
    assert.throws(() => validateAppLockCandidate({
      ...seed,
      candidates: [...seed.candidates, duplicate],
    }), Error, "duplicate candidate identity");
  }
});
