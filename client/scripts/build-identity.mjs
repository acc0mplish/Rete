// Build-time base desktop build identity loader shared by the Tauri wrapper.
// The checked-in setting is `client/build-identity.json`; validation lives in
// the Rust `airhand-build-identity` binary, which uses the same strict loader
// as `client/src-tauri/build.rs`.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { repoRootFor } from "./white-label.mjs";

export const BUILD_IDENTITY_CONFIG_NAME = "build-identity.json";

export function resolveBuildIdentityPath(clientDir, raw = "") {
  const value = String(raw ?? "").trim();
  if (!value) return path.join(clientDir, BUILD_IDENTITY_CONFIG_NAME);
  if (path.isAbsolute(value)) return value;
  const repoRoot = repoRootFor(clientDir);
  const repoRelative = path.resolve(repoRoot, value);
  if (existsSync(repoRelative)) return repoRelative;
  const cwdRelative = path.resolve(process.cwd(), value);
  if (existsSync(cwdRelative)) return cwdRelative;
  return repoRelative;
}

export function buildIdentityPaths(clientDir) {
  const outDir = path.join(clientDir, "src-tauri", "gen", "build-identity");
  return {
    outDir,
    tauriPath: path.join(outDir, "tauri.conf.json"),
  };
}

export function generateBuildIdentity({ clientDir, configPathRaw = "", run = spawnSync }) {
  const configPath = resolveBuildIdentityPath(clientDir, configPathRaw);
  const paths = { ...buildIdentityPaths(clientDir), configPath };
  const manifestPath = path.join(repoRootFor(clientDir), "crates", "airhand-entitlement", "Cargo.toml");
  const result = run(
    "cargo",
    [
      "run",
      "--quiet",
      "--manifest-path",
      manifestPath,
      "--bin",
      "airhand-build-identity",
      "--",
      "--config",
      configPath,
      "--tauri-out",
      paths.tauriPath,
    ],
    { cwd: repoRootFor(clientDir), env: process.env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`build identity validation failed (exit ${result.status ?? 1})`);
  }
  const tauriConfig = JSON.parse(readFileSync(paths.tauriPath, "utf8"));
  return { tauriConfig, paths, configPath };
}
