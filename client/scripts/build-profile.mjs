#!/usr/bin/env node
// Build the client with a profile/test feature set (M0-25/M0-17 contract).
//
// Usage:
//   node scripts/build-profile.mjs [--out DIR] [--no-typecheck] [feature ...]
// A feature name such as `test-no-terminal` sets AIRHAND_FEATURES so the Vite
// plugin omits that module route and its chunk from the build.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
let outDir = null;
let typecheck = true;
const features = [];
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--out") outDir = args[++i];
  else if (arg === "--no-typecheck") typecheck = false;
  else if (!arg.startsWith("-")) features.push(arg);
  else throw new Error(`unknown option: ${arg}`);
}

const env = { ...process.env };
if (features.length > 0) {
  const existing = (env.AIRHAND_FEATURES ?? "").split(/[,\s]+/).filter(Boolean);
  env.AIRHAND_FEATURES = [...new Set([...existing, ...features])].join(",");
}
const run = (cmd, cmdArgs) => {
  const result = spawnSync(cmd, cmdArgs, { cwd: clientDir, env, stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
if (typecheck) run(process.execPath, [path.join(clientDir, "node_modules/typescript/bin/tsc"), "--noEmit"]);
const vite = path.join(clientDir, "node_modules/vite/bin/vite.js");
const viteArgs = [vite, "build"];
if (outDir) viteArgs.push("--outDir", outDir, "--emptyOutDir");
run(process.execPath, viteArgs);
