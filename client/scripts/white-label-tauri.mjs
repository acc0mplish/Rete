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
import {
  buildProfileFromArgs,
  generateWhiteLabel,
  profileInfoPlistConfigs,
  tauriArgs,
} from "./white-label.mjs";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rawConfig = process.env.AIRHAND_WHITE_LABEL_CONFIG?.trim();
let args = process.argv.slice(2);
const profile = buildProfileFromArgs(args, process.env);
try {
  if (rawConfig) {
    const loaded = generateWhiteLabel({
      clientDir,
      configPathRaw: rawConfig,
      buildRootRaw: process.env.AIRHAND_WHITE_LABEL_ROOT,
    });
    args = tauriArgs(args, loaded.paths.tauriPath, profileInfoPlistConfigs(clientDir, profile));
  } else {
    const loaded = generateBuildIdentity({ clientDir });
    args = tauriArgs(args, loaded.paths.tauriPath, profileInfoPlistConfigs(clientDir, profile));
  }
} catch (error) {
  const label = rawConfig ? "white-label build failed" : "build identity validation failed";
  console.error(`${label}: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

const bin = process.platform === "win32" ? "tauri.cmd" : "tauri";
const buildEnv = { ...process.env };
if (!buildEnv.AIRHAND_PROFILE && !buildEnv.AIRHAND_BUILD_PROFILE && profile !== "full") {
  // The Tauri beforeBuildCommand runs the frontend profile build; keep it in
  // sync with the Cargo profile feature passed to the CLI.
  buildEnv.AIRHAND_PROFILE = profile;
}
const env = {
  ...buildEnv,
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
