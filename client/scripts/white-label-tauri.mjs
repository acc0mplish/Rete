#!/usr/bin/env node
// Tauri CLI wrapper that forwards --config for the effective build identity.
//
// When RETE_WHITE_LABEL_CONFIG is set, the white-label build setting is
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
import { macNoticeConfigs } from "./mac-notices.mjs";
import {
  DESKTOP_PROFILES,
  ensureProfileFeature,
  generateWhiteLabel,
  profileInfoPlistConfigs,
  readBuildEnv,
  resolveBuildProfile,
  shellArgsForPlatform,
  tauriArgs,
} from "./white-label.mjs";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rawConfig = readBuildEnv(process.env, "WHITE_LABEL_CONFIG")?.trim();
const originalArgs = process.argv.slice(2);
let args = originalArgs;
let profile = "full";
let buildEnv = { ...process.env };
try {
  let loaded;
  let planProfile = null;
  if (rawConfig) {
    loaded = generateWhiteLabel({
      clientDir,
      configPathRaw: rawConfig,
      buildRootRaw: readBuildEnv(process.env, "WHITE_LABEL_ROOT"),
    });
    // The emitted plan profile is authoritative; resolveBuildProfile rejects
    // feature/env conflicts instead of mixing Rust, frontend and plist profiles.
    planProfile = loaded.plan?.profile ?? null;
  } else {
    loaded = generateBuildIdentity({ clientDir });
  }
  const resolved = resolveBuildProfile({
    args: originalArgs,
    env: process.env,
    planProfile,
  });
  profile = resolved.profile;
  if (!DESKTOP_PROFILES.includes(profile)) {
    throw new Error(`unsupported desktop profile: ${profile}`);
  }
  const profileArgs = ensureProfileFeature(originalArgs, profile);
  const configOptions = {
    args: profileArgs,
    env: process.env,
    platform: process.platform,
  };
  args = tauriArgs(profileArgs, loaded.paths.tauriPath, [
    ...profileInfoPlistConfigs(clientDir, profile, configOptions),
    ...macNoticeConfigs(clientDir, configOptions),
  ]);
} catch (error) {
  const label = rawConfig ? "white-label build failed" : "build identity validation failed";
  console.error(`${label}: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}

// The Tauri beforeBuildCommand runs the frontend profile build; keep the
// frontend environment and Cargo profile feature on the same authoritative
// profile resolved above.
buildEnv.RETE_PROFILE = profile;
buildEnv.RETE_BUILD_PROFILE = profile;
const bin = process.platform === "win32" ? "tauri.cmd" : "tauri";
const env = {
  ...buildEnv,
  PATH: `${path.join(clientDir, "node_modules", ".bin")}${path.delimiter}${process.env.PATH ?? ""}`,
};
const result = spawnSync(bin, shellArgsForPlatform(args, process.platform), {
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
