#!/usr/bin/env node
// Tauri CLI wrapper that forwards --config for the effective build identity.
//
// When AIRHAND_WHITE_LABEL_CONFIG is set, the white-label build setting is
// validated through the M4 loader and its generated Tauri override is passed
// to `tauri build` / `tauri dev`. Otherwise the checked-in base desktop build
// identity (`client/build-identity.json`) is validated and its override is
// passed, so the base product name and bundle identifier come from one
// setting too. Other Tauri CLI subcommands (for example `tauri info`) or a
// direct CLI invocation read the matching base fallbacks in
// `client/src-tauri/tauri.conf.json`, which the tests keep in sync with
// `client/build-identity.json`.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateBuildIdentity } from "./build-identity.mjs";
import { generateWhiteLabel, tauriArgs } from "./white-label.mjs";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rawConfig = process.env.AIRHAND_WHITE_LABEL_CONFIG?.trim();
let args = process.argv.slice(2);
try {
  if (rawConfig) {
    const loaded = generateWhiteLabel({
      clientDir,
      configPathRaw: rawConfig,
      buildRootRaw: process.env.AIRHAND_WHITE_LABEL_ROOT,
    });
    args = tauriArgs(args, loaded.paths.tauriPath);
  } else {
    const loaded = generateBuildIdentity({ clientDir });
    args = tauriArgs(args, loaded.paths.tauriPath);
  }
} catch (error) {
  const label = rawConfig ? "white-label build failed" : "build identity validation failed";
  console.error(`${label}: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

const bin = process.platform === "win32" ? "tauri.cmd" : "tauri";
const env = {
  ...process.env,
  PATH: `${path.join(clientDir, "node_modules", ".bin")}${path.delimiter}${process.env.PATH ?? ""}`,
};
const result = spawnSync(bin, args, {
  cwd: clientDir,
  env,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
