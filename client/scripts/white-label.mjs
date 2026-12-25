// Build-time white-label loading helpers shared by build-profile, the Vite
// config and the Tauri wrapper. Validation lives in the Rust
// `airhand-white-label-build` binary, which calls the existing M4 loader.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

export const WHITE_LABEL_CONFIG_ENV = "AIRHAND_WHITE_LABEL_CONFIG";
export const WHITE_LABEL_ROOT_ENV = "AIRHAND_WHITE_LABEL_ROOT";
export const WHITE_LABEL_PLAN_ENV = "AIRHAND_WHITE_LABEL_PLAN";
export const WHITE_LABEL_ASSETS_ENV = "AIRHAND_WHITE_LABEL_ASSETS_DIR";

export function repoRootFor(clientDir) {
  return path.resolve(clientDir, "..");
}

export function resolveConfigPath(clientDir, raw) {
  const value = String(raw ?? "").trim();
  if (!value) throw new Error("missing white-label build setting path");
  if (path.isAbsolute(value)) return value;
  const repoRoot = repoRootFor(clientDir);
  const repoRelative = path.resolve(repoRoot, value);
  if (existsSync(repoRelative)) return repoRelative;
  const cwdRelative = path.resolve(process.cwd(), value);
  if (existsSync(cwdRelative)) return cwdRelative;
  return repoRelative;
}

export function whiteLabelPaths(clientDir) {
  const outDir = path.join(clientDir, "src-tauri", "gen", "white-label");
  return {
    outDir,
    planPath: path.join(outDir, "plan.json"),
    tauriPath: path.join(outDir, "tauri.conf.json"),
    assetsDir: path.join(outDir, "assets"),
  };
}

export function generateWhiteLabel({ clientDir, configPathRaw, buildRootRaw, run = spawnSync }) {
  const configPath = resolveConfigPath(clientDir, configPathRaw);
  const buildRoot = buildRootRaw ? path.resolve(repoRootFor(clientDir), String(buildRootRaw).trim()) : path.dirname(configPath);
  const paths = { ...whiteLabelPaths(clientDir), configPath, buildRoot };
  const manifestPath = path.join(repoRootFor(clientDir), "crates", "airhand-entitlement", "Cargo.toml");
  const result = run(
    "cargo",
    [
      "run",
      "--quiet",
      "--manifest-path",
      manifestPath,
      "--bin",
      "airhand-white-label-build",
      "--",
      "--config",
      configPath,
      "--root",
      buildRoot,
      "--plan-out",
      paths.planPath,
      "--tauri-out",
      paths.tauriPath,
      "--assets-out",
      paths.assetsDir,
    ],
    { cwd: repoRootFor(clientDir), env: process.env, stdio: "inherit" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`white-label build setting validation failed (exit ${result.status ?? 1})`);
  }
  const plan = JSON.parse(readFileSync(paths.planPath, "utf8"));
  return { plan, paths, configPath, buildRoot };
}

export function applyWhiteLabelEnv(env, plan, paths) {
  const next = {
    ...env,
    [WHITE_LABEL_CONFIG_ENV]: paths.configPath,
    [WHITE_LABEL_ROOT_ENV]: paths.buildRoot,
    [WHITE_LABEL_PLAN_ENV]: paths.planPath,
    [WHITE_LABEL_ASSETS_ENV]: paths.assetsDir,
  };
  for (const key of ["AIRHAND_PROFILE", "AIRHAND_BUILD_PROFILE"]) {
    const existing = next[key];
    if (existing && existing !== plan.profile) {
      throw new Error(`${key}=${existing} conflicts with white-label profile ${plan.profile}`);
    }
    next[key] = plan.profile;
  }
  return next;
}

export function tauriArgs(args, overridePath, extraConfigs = []) {
  const subcommand = args[0];
  if (subcommand === "build" || subcommand === "dev") {
    const forwarded = [];
    if (overridePath) forwarded.push("--config", overridePath);
    for (const config of extraConfigs) forwarded.push("--config", config);
    return [subcommand, ...forwarded, ...args.slice(1)];
  }
  return [...args];
}

/** Resolves the desktop build profile from Tauri/Cargo CLI flags or env. */
export function buildProfileFromArgs(args, env = process.env) {
  const features = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--features" && i + 1 < args.length) {
      features.push(...String(args[++i]).split(/[,\s]+/).filter(Boolean));
    } else if (arg.startsWith("--features=")) {
      features.push(...arg.slice("--features=".length).split(/[,\s]+/).filter(Boolean));
    }
  }
  if (features.includes("profile-agent")) return "agent";
  if (features.includes("profile-controller")) return "controller";
  const configured = String(env.AIRHAND_PROFILE ?? env.AIRHAND_BUILD_PROFILE ?? "").trim();
  if (configured === "agent" || configured === "controller") return configured;
  return "full";
}

/**
 * Returns Tauri CLI `--config` values selecting the profile's macOS Info.plist
 * extension. The full profile is already configured by tauri.macos.conf.json;
 * controller/agent override `bundle.macOS.infoPlist` per build profile.
 */
export function profileInfoPlistConfigs(clientDir, profile) {
  if (profile !== "controller" && profile !== "agent") return [];
  const name = `Info.${profile}.plist`;
  if (!existsSync(path.join(clientDir, "src-tauri", name))) {
    throw new Error(`missing macOS profile Info.plist: src-tauri/${name}`);
  }
  return [JSON.stringify({ bundle: { macOS: { infoPlist: name } } })];
}

const ASSET_MIME = {
  png: "image/png",
  ico: "image/x-icon",
  icns: "image/icns",
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
};

export function assetDataUrl(assetsDir, fileName) {
  if (!fileName) return null;
  const full = path.join(assetsDir, fileName);
  if (!existsSync(full)) throw new Error(`missing emitted white-label asset: ${full}`);
  const extension = path.extname(fileName).slice(1).toLowerCase();
  const mime = ASSET_MIME[extension];
  if (!mime) throw new Error(`unsupported white-label asset extension: ${fileName}`);
  return `data:${mime};base64,${readFileSync(full).toString("base64")}`;
}

export function buildBrandingForVite(plan, assetsDir) {
  return {
    brandId: plan.brandId,
    profile: plan.profile,
    displayName: plan.displayName,
    iconAsset: plan.iconAsset,
    logoAsset: plan.logoAsset ?? null,
    theme: plan.theme,
    bundleId: plan.bundleId,
    applicationId: plan.applicationId,
    dataPath: plan.dataPath,
    serviceIdentifier: plan.serviceIdentifier,
    virtualDeviceIdentifier: plan.virtualDeviceIdentifier,
    defaultServer: plan.defaultServer,
    updateChannel: plan.updateChannel,
    updateAssetName: plan.updateAssetName,
    updateSigningKeyId: plan.updateSigningKeyId,
    iconSrc: assetDataUrl(assetsDir, plan.assets?.iconFile),
    logoSrc: assetDataUrl(assetsDir, plan.assets?.logoFile ?? null),
  };
}
