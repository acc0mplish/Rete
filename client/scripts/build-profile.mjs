#!/usr/bin/env node
// Build the client with a profile/test feature set (M0-25/M0-17 contract).
//
// Usage:
//   node scripts/build-profile.mjs [--out DIR] [--no-typecheck]
//       [--white-label PATH] [feature ...]
// A feature name such as `test-no-terminal` sets RETE_FEATURES so the Vite
// plugin omits that module route and its chunk from the build.
// A white-label build setting (also accepted through RETE_WHITE_LABEL_CONFIG)
// is validated by the Rust M4 loader before Vite reads the emitted plan.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  WHITE_LABEL_CONFIG_ENV,
  WHITE_LABEL_ROOT_ENV,
  applyWhiteLabelEnv,
  generateWhiteLabel,
  readBuildEnv,
  resolveBuildProfile,
} from "./white-label.mjs";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let outDir = null;
let typecheck = true;
let whiteLabel = null;
let whiteLabelRoot = null;
const features = [];
const splitFeatures = (value) =>
  String(value ?? "").split(/[,\s]+/).map((item) => item.trim()).filter(Boolean);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--out") outDir = args[++i];
  else if (arg === "--no-typecheck") typecheck = false;
  else if (arg === "--white-label") whiteLabel = args[++i];
  else if (arg === "--white-label-root") whiteLabelRoot = args[++i];
  else if (arg === "--features" || arg === "-f") {
    if (i + 1 >= args.length) throw new Error(`missing value for ${arg}`);
    features.push(...splitFeatures(args[++i]));
  } else if (arg.startsWith("--features=")) {
    features.push(...splitFeatures(arg.slice("--features=".length)));
  } else if (arg.startsWith("-f=")) {
    features.push(...splitFeatures(arg.slice("-f=".length)));
  } else if (arg.startsWith("-f") && arg.length > 2) {
    features.push(...splitFeatures(arg.slice(2)));
  } else if (!arg.startsWith("-")) {
    features.push(...splitFeatures(arg));
  } else throw new Error(`unknown option: ${arg}`);
}

let env = { ...process.env };
let planProfile = null;
const configPath = whiteLabel ?? readBuildEnv(env, "WHITE_LABEL_CONFIG") ?? "";
if (configPath.trim()) {
  try {
    const loaded = generateWhiteLabel({
      clientDir,
      configPathRaw: configPath,
      buildRootRaw: whiteLabelRoot ?? readBuildEnv(env, "WHITE_LABEL_ROOT"),
    });
    env = applyWhiteLabelEnv(env, loaded.plan, loaded.paths);
    planProfile = loaded.plan?.profile ?? null;
  } catch (error) {
    console.error(`white-label build failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
try {
  const { profile } = resolveBuildProfile({ features, env, planProfile });
  env.RETE_PROFILE = profile;
  env.RETE_BUILD_PROFILE = profile;
} catch (error) {
  console.error(`build profile resolution failed: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
if (features.length > 0) {
  const existing = (readBuildEnv(env, "FEATURES") ?? "").split(/[,\s]+/).filter(Boolean);
  env.RETE_FEATURES = [...new Set([...existing, ...features])].join(",");
}
const run = (cmd, cmdArgs) => {
  const result = spawnSync(cmd, cmdArgs, { cwd: clientDir, env, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
};
// Release jobs stage a public file. Vite copies it verbatim, even for web builds.
const noticeName = "rete-package-notices.html";
const staged = path.join(clientDir, "public", noticeName);
const dist = path.resolve(clientDir, outDir ?? "dist");
const packaged = path.join(dist, noticeName);
const platform = env.TAURI_ENV_PLATFORM;
const hasStaged = existsSync(staged);
const generate = env.RETE_PACKAGE_NOTICES === "1";
const notices = (...args) => run(process.platform === "win32" ? "python" : "python3", [
  path.join(clientDir, "../scripts/ci/generate_sbom.py"),
  "--profile", env.RETE_PROFILE, "--platform", platform === "darwin" ? "macos" : platform, ...args,
]);
if ((hasStaged || generate) && !platform) {
  throw new Error(`Web build cannot include desktop notices. Remove public/${noticeName} and unset RETE_PACKAGE_NOTICES.`);
}
if (hasStaged) notices("--validate-notices", staged);
if (typecheck) run(process.execPath, [path.join(clientDir, "node_modules/typescript/bin/tsc"), "--noEmit"]);
const vite = path.join(clientDir, "node_modules/vite/bin/vite.js");
const viteArgs = [vite, "build"];
if (outDir) viteArgs.push("--outDir", outDir, "--emptyOutDir");
run(process.execPath, viteArgs);
if (generate && !hasStaged) notices("--notices-out", packaged);
if (hasStaged || generate) {
  notices("--validate-notices", packaged, "--frontend-dist", dist);
} else if (existsSync(packaged)) {
  throw new Error(`Unexpected package notice in ${dist}`);
}
