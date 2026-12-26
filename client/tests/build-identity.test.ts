// Base desktop build identity helper tests.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BUILD_IDENTITY_CONFIG_NAME,
  buildIdentityPaths,
  generateBuildIdentity,
  resolveBuildIdentityPath,
} from "../scripts/build-identity.mjs";

const clientRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("checked-in build identity keeps the current airhand base values", () => {
  const configPath = path.join(clientRoot, BUILD_IDENTITY_CONFIG_NAME);
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  assert.equal(config.schema_version, 1);
  assert.equal(config.product_name, "Airhand");
  assert.equal(config.bundle_id, "app.airhand.client");
  assert.equal(config.application_id, "app.airhand.android");
  assert.equal(config.data_path, "airhand");
  assert.equal(config.service_identifier, "Airhand");
  assert.equal(config.virtual_device_identifier, "airhand-virtual-display");
  assert.equal(config.default_server, "127.0.0.1:4433");
  assert.equal(config.update_channel_prefix, "stable");
  assert.equal(config.update_asset_name, "Airhand_{version}_{profile}_{target}");
  assert.equal(
    config.update_asset_name
      .replace("{version}", "1.2.3")
      .replace("{profile}", "full")
      .replace("{target}", "macos-arm64.dmg"),
    "Airhand_1.2.3_full_macos-arm64.dmg",
  );
});

test("static Tauri config keeps matching base identity fallbacks for direct CLI use", () => {
  const identity = JSON.parse(
    readFileSync(path.join(clientRoot, BUILD_IDENTITY_CONFIG_NAME), "utf8"),
  );
  const staticConfig = JSON.parse(
    readFileSync(path.join(clientRoot, "src-tauri", "tauri.conf.json"), "utf8"),
  );
  // `identifier` is required by tauri-utils Config, and direct CLI subcommands
  // such as `tauri info` or `tauri build` read this checked-in file without the
  // wrapper's generated `--config` override. Keep the fallbacks synced with
  // build-identity.json, which remains the single build-time source.
  assert.equal(staticConfig.productName, identity.product_name);
  assert.equal(staticConfig.identifier, identity.bundle_id);
});

test("build identity paths default to the checked-in client setting", () => {
  const clientDir = mkdtempSync(path.join(tmpdir(), "rete-build-identity-"));
  try {
    const configPath = resolveBuildIdentityPath(clientDir);
    assert.equal(configPath, path.join(clientDir, "build-identity.json"));
    assert.equal(resolveBuildIdentityPath(clientDir, "/tmp/other.json"), "/tmp/other.json");
    assert.deepEqual(buildIdentityPaths(clientDir), {
      outDir: path.join(clientDir, "src-tauri/gen/build-identity"),
      tauriPath: path.join(clientDir, "src-tauri/gen/build-identity/tauri.conf.json"),
    });
  } finally {
    rmSync(clientDir, { recursive: true, force: true });
  }
});

test("generateBuildIdentity validates through the Rust binary and reads its override", () => {
  const clientDir = mkdtempSync(path.join(tmpdir(), "rete-client-"));
  try {
    let command;
    let args;
    const fakeRun = (cmd, cmdArgs) => {
      command = cmd;
      args = cmdArgs;
      const flag = (name) => cmdArgs[cmdArgs.indexOf(name) + 1];
      const tauriOut = flag("--tauri-out");
      mkdirSync(path.dirname(tauriOut), { recursive: true });
      writeFileSync(
        tauriOut,
        JSON.stringify({ productName: "Airhand", identifier: "app.airhand.client" }),
      );
      return { status: 0 };
    };
    const loaded = generateBuildIdentity({ clientDir, run: fakeRun });
    assert.equal(command, "cargo");
    assert.ok(args.includes("airhand-build-identity"));
    assert.equal(args[args.indexOf("--config") + 1], path.join(clientDir, "build-identity.json"));
    assert.equal(
      loaded.paths.tauriPath,
      path.join(clientDir, "src-tauri/gen/build-identity/tauri.conf.json"),
    );
    assert.deepEqual(loaded.tauriConfig, {
      productName: "Airhand",
      identifier: "app.airhand.client",
    });
    assert.throws(
      () => generateBuildIdentity({ clientDir, run: () => ({ status: 1 }) }),
      /build identity validation failed/,
    );
  } finally {
    rmSync(clientDir, { recursive: true, force: true });
  }
});
