#!/usr/bin/env node
// Resolve the optional white-label build plan into platform build settings.
//
// The M4 loader (`airhand-white-label-build`) emits one validated plan JSON
// document from the single white-label build setting. Android Gradle and the
// iOS build scripts read that plan through this helper so identifiers,
// display name, default server, update metadata and branding assets do not
// need to be duplicated in each platform build file. When no plan is supplied
// the existing base `airhand` defaults are returned unchanged.
//
// Usage:
//   node scripts/mobile/white-label-config.mjs gradle-properties [--plan PATH]
//   node scripts/mobile/white-label-config.mjs xcode-args [--plan PATH] [--stage-root IOS_DIR]
//   node scripts/mobile/white-label-config.mjs value --field NAME [--plan PATH]
//
// If --plan is omitted, AIRHAND_WHITE_LABEL_PLAN is used when present.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLAN_ENV = "AIRHAND_WHITE_LABEL_PLAN";
export const ROOT_ENV = "AIRHAND_WHITE_LABEL_ROOT";
export const ASSETS_ENV = "AIRHAND_WHITE_LABEL_ASSETS_DIR";

export const BASE = Object.freeze({
  brandId: "",
  profile: "",
  displayName: "Airhand",
  bundleId: "app.airhand.client",
  iosBundleId: "app.airhand.ios",
  applicationId: "app.airhand.android",
  dataPath: "airhand",
  serviceIdentifier: "Airhand",
  virtualDeviceIdentifier: "airhand-virtual-display",
  defaultServer: "127.0.0.1:4433",
  updateChannel: "",
  updateAssetName: "",
  updateSigningKeyId: "",
  iconBackground: "#FFFFFF",
  logoName: "Logo",
  appIconName: "AppIcon",
  whiteLabelLogoName: "WhiteLabelLogo",
  whiteLabelAppIconName: "WhiteLabelIcon",
  whiteLabelIconResource: "@mipmap/ic_launcher_white_label",
});

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

const REQUIRED_STRING_FIELDS = [
  ["brandId", "brand_id"],
  ["profile", "profile"],
  ["displayName", "display_name"],
  ["bundleId", "bundle_id"],
  ["applicationId", "application_id"],
  ["dataPath", "data_path"],
  ["serviceIdentifier", "service_identifier"],
  ["virtualDeviceIdentifier", "virtual_device_identifier"],
  ["defaultServer", "default_server"],
  ["updateChannel", "update_channel"],
  ["updateAssetName", "update_asset_name"],
  ["updateSigningKeyId", "update_signing_key_id"],
];

function fail(message) {
  throw new Error(message);
}

function requireScalarString(plan, field, sourceField) {
  const value = plan?.[field];
  if (typeof value !== "string" || value.trim() === "") {
    fail(`white-label plan field ${field} (${sourceField}) is missing or empty`);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    fail(`white-label plan field ${field} contains a control character`);
  }
  return value;
}

function requireAssetName(value, field) {
  if (typeof value !== "string" || value.trim() === "") {
    fail(`white-label plan field ${field} is missing or empty`);
  }
  if (value !== path.basename(value) || value === "." || value === "..") {
    fail(`white-label plan field ${field} must be a plain file name: ${value}`);
  }
  return value;
}

/** Validates the fields used by platform builds in one emitted plan object. */
export function validatePlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    fail("white-label plan must be a JSON object");
  }
  const values = {};
  for (const [field, sourceField] of REQUIRED_STRING_FIELDS) {
    values[field] = requireScalarString(plan, field, sourceField);
  }
  const assets = plan.assets;
  if (!assets || typeof assets !== "object" || Array.isArray(assets)) {
    fail("white-label plan field assets is missing or invalid");
  }
  values.iconFile = requireAssetName(assets.iconFile, "assets.iconFile");
  if (assets.logoFile !== null && assets.logoFile !== undefined) {
    values.logoFile = requireAssetName(assets.logoFile, "assets.logoFile");
  } else {
    if (typeof plan.logoAsset === "string" && plan.logoAsset.trim() !== "") {
      fail("white-label plan has logoAsset but assets.logoFile is empty");
    }
    values.logoFile = null;
  }
  const background = plan?.theme?.light?.background;
  values.iconBackground =
    typeof background === "string" && /^#[0-9A-Fa-f]{6}$/.test(background)
      ? background
      : BASE.iconBackground;
  if (typeof values.updateSigningKeyId === "string" && !/^[0-9a-fA-F]{32}$/.test(values.updateSigningKeyId)) {
    fail("white-label plan field updateSigningKeyId must be 32 hex characters");
  }
  return values;
}

/** Resolves a raw plan path against the caller's cwd and the repository root. */
export function resolvePlanPath(raw, cwd = process.cwd(), repoRoot = REPO_ROOT) {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  if (path.isAbsolute(value)) {
    if (!existsSync(value)) fail(`white-label plan not found: ${value}`);
    return value;
  }
  for (const base of [cwd, repoRoot]) {
    const candidate = path.resolve(base, value);
    if (existsSync(candidate)) return candidate;
  }
  fail(`white-label plan not found: ${value} (checked ${cwd} and ${repoRoot})`);
}

function resolveAsset(planPath, plan, file, assetPath, options) {
  const candidates = [];
  if (options.assetsDir) candidates.push(path.resolve(options.assetsDir, file));
  else {
    if (process.env[ASSETS_ENV]?.trim()) {
      candidates.push(path.resolve(process.env[ASSETS_ENV].trim(), file));
    }
    candidates.push(path.join(path.dirname(planPath), "assets", file));
  }
  const root = options.root || process.env[ROOT_ENV]?.trim() || path.dirname(planPath);
  if (typeof assetPath === "string" && assetPath.trim() !== "") {
    candidates.push(path.resolve(root, assetPath));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** Resolves one optional plan into base-defaulted platform identity values. */
export function resolveWhiteLabel({ planPathRaw = null, assetsDir = null, root = null, cwd = process.cwd(), repoRoot = REPO_ROOT } = {}) {
  const raw = planPathRaw ?? process.env[PLAN_ENV];
  if (!raw || !String(raw).trim()) return { planned: false, ...BASE, iconPath: null, logoPath: null, assetsDir: null };
  const planPath = resolvePlanPath(raw, cwd, repoRoot);
  let plan;
  try {
    plan = JSON.parse(readFileSync(planPath, "utf8"));
  } catch (error) {
    fail(`cannot read white-label plan ${planPath}: ${error instanceof Error ? error.message : error}`);
  }
  const planValues = validatePlan(plan);
  const resolvedAssetsDir = assetsDir || process.env[ASSETS_ENV]?.trim() || path.join(path.dirname(planPath), "assets");
  const iconPath = resolveAsset(planPath, plan, planValues.iconFile, plan.iconAsset, { assetsDir, root });
  if (!iconPath) {
    fail(`white-label icon asset not found: ${planValues.iconFile} (plan ${planPath}, assets ${resolvedAssetsDir})`);
  }
  const logoPath = planValues.logoFile
    ? resolveAsset(planPath, plan, planValues.logoFile, plan.logoAsset, { assetsDir, root })
    : null;
  if (planValues.logoFile && !logoPath) {
    fail(`white-label logo asset not found: ${planValues.logoFile} (plan ${planPath}, assets ${resolvedAssetsDir})`);
  }
  return {
    planned: true,
    ...planValues,
    planPath,
    assetsDir: resolvedAssetsDir,
    iconPath,
    logoPath,
  };
}

function escapeJavaProperty(value) {
  let out = "";
  let leading = true;
  for (const ch of String(value ?? "")) {
    const code = ch.codePointAt(0);
    if (ch === "\\") out += "\\\\";
    else if (ch === "\n") out += "\\n";
    else if (ch === "\r") out += "\\r";
    else if (ch === "\t") out += "\\t";
    else if (leading && ch === " ") out += "\\ ";
    else if (code < 0x20 || code > 0x7e) {
      if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, "0")}`;
      else {
        const offset = code - 0x10000;
        const hi = 0xd800 + (offset >> 10);
        const lo = 0xdc00 + (offset & 0x3ff);
        out += `\\u${hi.toString(16).padStart(4, "0")}\\u${lo.toString(16).padStart(4, "0")}`;
      }
    } else out += ch;
    if (ch !== " ") leading = false;
  }
  return out;
}

/** Java `.properties` document consumed by Android Gradle. */
export function gradleProperties(resolved) {
  const entries = {
    planned: resolved.planned ? "true" : "false",
    brandId: resolved.brandId,
    profile: resolved.profile,
    displayName: resolved.displayName,
    bundleId: resolved.bundleId,
    applicationId: resolved.applicationId,
    dataPath: resolved.dataPath,
    serviceIdentifier: resolved.serviceIdentifier,
    virtualDeviceIdentifier: resolved.virtualDeviceIdentifier,
    defaultServer: resolved.defaultServer,
    updateChannel: resolved.updateChannel,
    updateAssetName: resolved.updateAssetName,
    updateSigningKeyId: resolved.updateSigningKeyId,
    iconBackground: resolved.iconBackground,
    iconPath: resolved.iconPath ?? "",
    logoPath: resolved.logoPath ?? "",
    manifestIcon: resolved.iconPath ? BASE.whiteLabelIconResource : "@mipmap/ic_launcher",
  };
  return (
    Object.entries(entries)
      .map(([key, value]) => `${key}=${escapeJavaProperty(value)}`)
      .join("\n") + "\n"
  );
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");
}

function stageIosAppIcon(iconPath, stageRoot) {
  const targetDir = path.join(stageRoot, "Airhand", "Assets.xcassets", "WhiteLabelIcon.appiconset");
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  const dest = path.join(targetDir, "icon-1024.png");
  let resized = false;
  if (process.platform === "darwin") {
    const result = spawnSync("sips", ["-z", "1024", "1024", iconPath, "--out", dest], {
      encoding: "utf8",
    });
    resized = result.status === 0 && existsSync(dest);
  }
  if (!resized) copyFileSync(iconPath, dest);
  writeJson(path.join(targetDir, "Contents.json"), {
    images: [{ filename: "icon-1024.png", idiom: "universal", platform: "ios", size: "1024x1024" }],
    info: { author: "xcode", version: 1 },
  });
}

function stageIosLogo(logoPath, stageRoot) {
  const targetDir = path.join(stageRoot, "Airhand", "Assets.xcassets", "WhiteLabelLogo.imageset");
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  copyFileSync(logoPath, path.join(targetDir, "Logo.png"));
  writeJson(path.join(targetDir, "Contents.json"), {
    images: [{ filename: "Logo.png", idiom: "universal" }],
    info: { author: "xcode", version: 1 },
  });
}

/** Prepares generated iOS assets and returns xcodebuild `KEY=VALUE` settings. */
export function xcodeArgs(resolved, { stageRoot = null } = {}) {
  const settings = {
    AIRHAND_BUNDLE_ID: resolved.planned ? resolved.bundleId : BASE.iosBundleId,
    AIRHAND_DISPLAY_NAME: resolved.displayName,
    AIRHAND_DATA_PATH: resolved.dataPath,
    AIRHAND_BRAND_ID: resolved.brandId,
    AIRHAND_LOGO_NAME: BASE.logoName,
    ASSETCATALOG_COMPILER_APPICON_NAME: BASE.appIconName,
    AIRHAND_UPDATE_CHANNEL: resolved.updateChannel,
    AIRHAND_UPDATE_ASSET_NAME: resolved.updateAssetName,
    AIRHAND_UPDATE_SIGNING_KEY_ID: resolved.updateSigningKeyId,
  };
  if (resolved.planned) {
    if (stageRoot) {
      stageIosAppIcon(resolved.iconPath, stageRoot);
      settings.ASSETCATALOG_COMPILER_APPICON_NAME = BASE.whiteLabelAppIconName;
      if (resolved.logoPath) {
        stageIosLogo(resolved.logoPath, stageRoot);
        settings.AIRHAND_LOGO_NAME = BASE.whiteLabelLogoName;
      }
    }
  }
  return (
    Object.entries(settings)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n") + "\n"
  );
}

export function fieldValue(resolved, field) {
  if (field === "iconPath") return resolved.iconPath ?? "";
  if (field === "logoPath") return resolved.logoPath ?? "";
  if (field === "iosBundleId") return resolved.planned ? resolved.bundleId : BASE.iosBundleId;
  if (!(field in resolved)) fail(`unknown plan field: ${field}`);
  return resolved[field] ?? "";
}

function parseCli(argv) {
  const args = [...argv];
  const command = args.shift() ?? "";
  const options = {};
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === "--plan") options.plan = args.shift();
    else if (arg === "--stage-root") options.stageRoot = args.shift();
    else if (arg === "--assets-dir") options.assetsDir = args.shift();
    else if (arg === "--root") options.root = args.shift();
    else if (arg === "--field") options.field = args.shift();
    else fail(`unknown option: ${arg}`);
  }
  return { command, options };
}

export function main(argv = process.argv.slice(2)) {
  const { command, options } = parseCli(argv);
  if (!command) {
    fail("usage: white-label-config.mjs <gradle-properties|xcode-args|value> [--plan PATH]");
  }
  const planPathRaw = options.plan ?? process.env[PLAN_ENV] ?? null;
  const resolved = resolveWhiteLabel({
    planPathRaw,
    assetsDir: options.assetsDir,
    root: options.root,
  });
  if (command === "gradle-properties") {
    process.stdout.write(gradleProperties(resolved));
  } else if (command === "xcode-args") {
    process.stdout.write(xcodeArgs(resolved, { stageRoot: options.stageRoot }));
  } else if (command === "value") {
    if (!options.field) fail("value requires --field NAME");
    process.stdout.write(`${fieldValue(resolved, options.field)}\n`);
  } else {
    fail(`unknown command: ${command}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(`white-label config: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
