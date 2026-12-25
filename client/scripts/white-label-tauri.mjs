#!/usr/bin/env node
// Tauri CLI wrapper that forwards --config for a white-label build setting.
//
// When AIRHAND_WHITE_LABEL_CONFIG is unset the arguments are forwarded
// unchanged, so base builds behave exactly like `tauri ...`. When it is set,
// the build setting is validated through the M4 loader and the generated
// Tauri override is passed to `tauri build` / `tauri dev`.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateWhiteLabel, tauriArgs } from "./white-label.mjs";

const clientDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const rawConfig = process.env.AIRHAND_WHITE_LABEL_CONFIG?.trim();
let args = process.argv.slice(2);
if (rawConfig) {
  try {
    const loaded = generateWhiteLabel({
      clientDir,
      configPathRaw: rawConfig,
      buildRootRaw: process.env.AIRHAND_WHITE_LABEL_ROOT,
    });
    args = tauriArgs(args, loaded.paths.tauriPath);
  } catch (error) {
    console.error(`white-label build failed: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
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
