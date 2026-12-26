// Build-time white-label loading helpers shared by build-profile, the Vite
// config and the Tauri wrapper. Validation lives in the Rust
// `rete-white-label-build` binary, which calls the existing M4 loader.
//
// New build settings use `RETE_*`; the legacy `AIRHAND_*` names are accepted
// as a fallback for one major release, with the new name taking precedence.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export const WHITE_LABEL_CONFIG_ENV = "RETE_WHITE_LABEL_CONFIG";
export const WHITE_LABEL_ROOT_ENV = "RETE_WHITE_LABEL_ROOT";
export const WHITE_LABEL_PLAN_ENV = "RETE_WHITE_LABEL_PLAN";
export const WHITE_LABEL_ASSETS_ENV = "RETE_WHITE_LABEL_ASSETS_DIR";
export const LEGACY_WHITE_LABEL_CONFIG_ENV = "AIRHAND_WHITE_LABEL_CONFIG";
export const LEGACY_WHITE_LABEL_ROOT_ENV = "AIRHAND_WHITE_LABEL_ROOT";
export const LEGACY_WHITE_LABEL_PLAN_ENV = "AIRHAND_WHITE_LABEL_PLAN";
export const LEGACY_WHITE_LABEL_ASSETS_ENV = "AIRHAND_WHITE_LABEL_ASSETS_DIR";

/** Reads one build environment value by suffix (for example `PROFILE`),
 * preferring `RETE_<suffix>` over the legacy `AIRHAND_<suffix>` name. */
export function readCompatEnv(env, suffix) {
  for (const prefix of ["RETE_", "AIRHAND_"]) {
    const raw = env?.[`${prefix}${suffix}`];
    if (raw === undefined || raw === null) continue;
    const value = String(raw);
    if (value.trim() !== "") return value;
  }
  return undefined;
}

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
  const manifestPath = path.join(repoRootFor(clientDir), "crates", "rete-entitlement", "Cargo.toml");
  const result = run(
    "cargo",
    [
      "run",
      "--quiet",
      "--manifest-path",
      manifestPath,
      "--bin",
      "rete-white-label-build",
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
  const { profile } = resolveBuildProfile({ env, planProfile: plan?.profile ?? null });
  return {
    ...env,
    [WHITE_LABEL_CONFIG_ENV]: paths.configPath,
    [WHITE_LABEL_ROOT_ENV]: paths.buildRoot,
    [WHITE_LABEL_PLAN_ENV]: paths.planPath,
    [WHITE_LABEL_ASSETS_ENV]: paths.assetsDir,
    RETE_PROFILE: profile,
    RETE_BUILD_PROFILE: profile,
  };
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

export const DESKTOP_PROFILES = Object.freeze(["full", "controller", "agent"]);

const KNOWN_PROFILES = new Set(["full", "controller", "agent", "relay", "web-console"]);
const PROFILE_FEATURES = Object.freeze({
  "profile-full": "full",
  "profile-controller": "controller",
  "profile-agent": "agent",
  "profile-relay": "relay",
  "profile-web-console": "web-console",
});
const FEATURE_FOR_PROFILE = Object.freeze({
  full: "profile-full",
  controller: "profile-controller",
  agent: "profile-agent",
});

function splitFeatures(value) {
  return String(value ?? "")
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Parses Cargo/Tauri feature flags from CLI arguments. Supports `-f`,
 * `--features`, their equals forms (`--features=a,b`, `-f=a,b`) and the
 * short attached form (`-fa,b`). Arguments after `--` are passthrough.
 */
export function cargoFeatureOptions(args = []) {
  const options = [];
  const features = [];
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === "--") break;
    if (arg === "--features" || arg === "-f") {
      const hasValue = i + 1 < args.length && !String(args[i + 1]).startsWith("-");
      if (hasValue) {
        const value = String(args[++i]);
        options.push({ index: i - 1, end: i, form: "separate", value });
        features.push(...splitFeatures(value));
      } else {
        options.push({ index: i, end: i, form: "missing", value: "" });
      }
    } else if (arg.startsWith("--features=")) {
      const value = arg.slice("--features=".length);
      options.push({ index: i, end: i, form: "equals", value });
      features.push(...splitFeatures(value));
    } else if (arg.startsWith("-f=")) {
      const value = arg.slice("-f=".length);
      options.push({ index: i, end: i, form: "equals", value });
      features.push(...splitFeatures(value));
    } else if (arg.startsWith("-f") && arg.length > 2) {
      const value = arg.slice(2);
      options.push({ index: i, end: i, form: "attached", value });
      features.push(...splitFeatures(value));
    }
  }
  return { options, features };
}

function normalizeProfile(value, label) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!KNOWN_PROFILES.has(text)) {
    throw new Error(`unknown build profile in ${label}: ${text}`);
  }
  return text;
}

function profileFromFeatureList(features) {
  const found = [
    ...new Set(
      features
        .map((feature) => PROFILE_FEATURES[feature])
        .filter(Boolean),
    ),
  ];
  if (found.length > 1) {
    throw new Error(`conflicting Cargo profile features: ${found.join(", ")}`);
  }
  return found[0] ?? null;
}

function profileFromEnv(env) {
  const primary = normalizeProfile(readCompatEnv(env, "PROFILE"), "RETE_PROFILE");
  const build = normalizeProfile(readCompatEnv(env, "BUILD_PROFILE"), "RETE_BUILD_PROFILE");
  if (primary && build && primary !== build) {
    throw new Error(
      `RETE_PROFILE=${primary} conflicts with RETE_BUILD_PROFILE=${build}`,
    );
  }
  return primary ?? build;
}

/**
 * Resolves one authoritative desktop build profile. A white-label plan profile
 * wins, but any explicit Cargo feature or environment profile that disagrees
 * is a conflict instead of a silently mixed build.
 */
export function resolveBuildProfile({
  args = [],
  features = [],
  env = process.env,
  planProfile = null,
} = {}) {
  const parsedFeatures = [
    ...features.flatMap((value) => splitFeatures(value)),
    ...cargoFeatureOptions(args).features,
  ];
  const fromPlan = normalizeProfile(planProfile, "white-label plan");
  const fromFeatures = profileFromFeatureList(parsedFeatures);
  const fromEnv = profileFromEnv(env);
  const sources = [
    ["white-label plan", fromPlan],
    ["Cargo features", fromFeatures],
    ["environment", fromEnv],
  ].filter(([, value]) => value);
  const chosen = fromPlan ?? fromFeatures ?? fromEnv ?? "full";
  const conflict = sources.find(([, value]) => value !== chosen);
  if (conflict) {
    const [label, value] = conflict;
    throw new Error(`${label} profile ${value} conflicts with resolved profile ${chosen}`);
  }
  return { profile: chosen };
}

/** Resolves the desktop build profile from Tauri/Cargo CLI flags or env. */
export function buildProfileFromArgs(args, env = process.env) {
  return resolveBuildProfile({ args, env }).profile;
}

/**
 * Ensures the Tauri/Cargo arguments activate the resolved profile feature when
 * default features would not already select it (for example a profile coming
 * from the environment or white-label plan, or `--no-default-features`).
 */
export function ensureProfileFeature(args = [], profile) {
  if (!DESKTOP_PROFILES.includes(profile)) return [...args];
  const { options, features } = cargoFeatureOptions(args);
  const featureName = FEATURE_FOR_PROFILE[profile];
  if (features.includes(featureName)) return [...args];
  const noDefaultFeatures = args.includes("--no-default-features");
  if (profile === "full" && !noDefaultFeatures) return [...args];
  const next = [...args];
  if (options.length > 0) {
    const option = options[0];
    if (option.form === "separate") {
      const existing = String(next[option.end]).trim();
      next[option.end] = existing ? `${existing},${featureName}` : featureName;
      return next;
    }
    if (option.form === "equals") {
      const raw = String(next[option.index]);
      const prefix = raw.startsWith("--features=") ? "--features=" : "-f=";
      next[option.index] = `${prefix}${option.value ? `${option.value},` : ""}${featureName}`;
      return next;
    }
    if (option.form === "attached") {
      next[option.index] = `-f${option.value ? `${option.value},` : ""}${featureName}`;
      return next;
    }
  }
  const subcommand = next[0];
  if (subcommand === "build" || subcommand === "dev") {
    next.splice(1, 0, "--features", featureName);
    return next;
  }
  return next;
}

/** Returns whether the Tauri invocation targets macOS */
export function isMacBuildTarget({
  args = [],
  env = process.env,
  platform = process.platform,
} = {}) {
  let target = String(env?.TAURI_ENV_TARGET_TRIPLE ?? "").trim();
  for (let i = 0; i < args.length; i++) {
    const arg = String(args[i]);
    if (arg === "--") break;
    if ((arg === "--target" || arg === "-t") && i + 1 < args.length) {
      target = String(args[++i]);
    } else if (arg.startsWith("--target=")) {
      target = arg.slice("--target=".length);
    }
  }
  if (target) return /(darwin|macos|apple)/i.test(target);
  const envPlatform = String(env?.TAURI_ENV_PLATFORM ?? "").trim().toLowerCase();
  if (envPlatform) return ["macos", "darwin", "apple"].includes(envPlatform);
  return platform === "darwin";
}

function profileInfoPlistConfigPath(clientDir, profile) {
  return path.join(clientDir, "src-tauri", "gen", "profile", `Info.${profile}.json`);
}

/**
 * Writes the Tauri `--config` JSON selecting the profile's macOS Info.plist
 * and returns its path. Only controller/agent build or dev invocations that
 * target macOS receive an override; Windows/Linux builds leave args untouched.
 * The file lives under the gitignored `src-tauri/gen/` tree so Windows
 * `shell: true` spawning never has to quote inline JSON.
 */
export function profileInfoPlistConfig(
  clientDir,
  profile,
  { args = [], env = process.env, platform = process.platform } = {},
) {
  const subcommand = args[0];
  if (subcommand !== "build" && subcommand !== "dev") return null;
  if (profile !== "controller" && profile !== "agent") return null;
  if (!isMacBuildTarget({ args, env, platform })) return null;
  const name = `Info.${profile}.plist`;
  if (!existsSync(path.join(clientDir, "src-tauri", name))) {
    throw new Error(`missing macOS profile Info.plist: src-tauri/${name}`);
  }
  const file = profileInfoPlistConfigPath(clientDir, profile);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({ bundle: { macOS: { infoPlist: name } } }, null, 2) + "\n",
  );
  return file;
}

/**
 * Returns Tauri CLI `--config` file paths selecting the profile's macOS
 * Info.plist extension. The full profile is already configured by
 * tauri.macos.conf.json; controller/agent override `bundle.macOS.infoPlist`.
 */
export function profileInfoPlistConfigs(clientDir, profile, options = {}) {
  const file = profileInfoPlistConfig(clientDir, profile, options);
  return file ? [file] : [];
}

/** Quotes one Windows cmd.exe argument when it contains shell metacharacters. */
export function quoteWindowsShellArg(value) {
  const text = String(value);
  if (text.length === 0) return '""';
  if (!/[\s"&|<>^()%!]/.test(text)) return text;
  return `"${text.replace(/"/g, '\\"')}"`;
}

/** Prepares arguments for the platform shell used by spawnSync. */
export function shellArgsForPlatform(args, platform = process.platform) {
  return platform === "win32" ? args.map(quoteWindowsShellArg) : [...args];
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
