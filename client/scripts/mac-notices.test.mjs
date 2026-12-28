import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { macNoticeConfigs } from "./mac-notices.mjs";
import { profileInfoPlistConfigs, tauriArgs } from "./white-label.mjs";

const noticeName = "rete-package-notices.html";
const configName = "tauri.notices.conf.json";
const generate = { RETE_PACKAGE_NOTICES: "1" };

function fixture(t) {
  const clientDir = mkdtempSync(path.join(tmpdir(), "rete mac notices "));
  t.after(() => rmSync(clientDir, { recursive: true, force: true }));
  mkdirSync(path.join(clientDir, "public"));
  mkdirSync(path.join(clientDir, "src-tauri"));
  const config = path.join(clientDir, "src-tauri", configName);
  return { clientDir, config };
}

for (const [name, args, env, platform, expected] of [
  ["native macOS", ["build"], generate, "darwin", true],
  ["explicit Darwin target", ["build", "--target", "aarch64-apple-darwin"], generate, "linux", true],
  ["macOS platform from Tauri", ["build"], { ...generate, TAURI_ENV_PLATFORM: "macos" }, "linux", true],
  ["ordinary build", ["build"], {}, "darwin", false],
  ["generation disabled", ["build"], { RETE_PACKAGE_NOTICES: "0" }, "darwin", false],
  ["development", ["dev"], generate, "darwin", false],
  ["other CLI subcommand", ["info"], generate, "darwin", false],
  ["Linux host", ["build"], generate, "linux", false],
  ["Windows target on macOS", ["build", "-t", "x86_64-pc-windows-msvc"], generate, "darwin", false],
  ["iOS subcommand", ["ios", "build"], generate, "darwin", false],
  ["iOS device target", ["build", "--target=aarch64-apple-ios"], generate, "darwin", false],
  ["iOS simulator target from Tauri", ["build"], {
    ...generate, TAURI_ENV_TARGET_TRIPLE: "aarch64-apple-ios-sim",
  }, "darwin", false],
]) {
  test(`macOS notices config selection: ${name}`, (t) => {
    const { clientDir, config } = fixture(t);
    assert.deepEqual(macNoticeConfigs(clientDir, { args, env, platform }), expected ? [config] : []);
  });
}

test("staged notices opt in only macOS builds", (t) => {
  const { clientDir, config } = fixture(t);
  writeFileSync(path.join(clientDir, "public", noticeName), "<html>Staged notices</html>");
  for (const env of [{}, generate]) {
    assert.deepEqual(macNoticeConfigs(clientDir, { args: ["build"], env, platform: "darwin" }), [config]);
  }
  for (const [args, platform] of [[["dev"], "darwin"], [["build"], "linux"]]) {
    assert.deepEqual(macNoticeConfigs(clientDir, { args, env: {}, platform }), []);
  }
});

for (const [name, profile] of [["base identity", "full"], ["white-label identity", "controller"]]) {
  test(`macOS notices follow identity and profile configs: ${name}`, (t) => {
    const { clientDir, config } = fixture(t);
    const override = path.join(clientDir, `${name}.json`);
    const args = ["build", "--config", "custom.json", "--bundles", "app"];
    const options = { args, env: generate, platform: "darwin" };
    const expected = ["build", "--config", override];
    if (profile === "controller") {
      writeFileSync(path.join(clientDir, "src-tauri", "Info.controller.plist"), "<plist/>");
      expected.push("--config", path.join(clientDir, "src-tauri", "gen", "profile", "Info.controller.json"));
    }
    const additionalConfigs = [
      ...profileInfoPlistConfigs(clientDir, profile, options),
      ...macNoticeConfigs(clientDir, options),
    ];
    expected.push("--config", config, ...args.slice(1));
    assert.deepEqual(tauriArgs(args, override, additionalConfigs), expected);
  });
}

test("checked-in Tauri config maps dist notices to the bundle resources root", () => {
  const config = JSON.parse(readFileSync(new URL(`../src-tauri/${configName}`, import.meta.url), "utf8"));
  assert.deepEqual(config.bundle.resources, { [`../dist/${noticeName}`]: noticeName });
});
