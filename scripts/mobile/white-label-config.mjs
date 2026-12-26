#!/usr/bin/env node
// Resolve the optional white-label build plan (or the checked-in base build
// identity) into platform build settings.
//
// The base identity lives in `client/build-identity.json` (W3 schema). The M4
// loader (`rete-white-label-build`) emits one validated plan JSON document
// from the single white-label build setting; when a plan is supplied its fields
// take precedence. Android Gradle, the iOS build scripts and the web console
// consume these values through this helper so identifiers, display name,
// default server, update metadata and branding assets do not need to be
// duplicated in each platform build file. When no plan is supplied the base
// `Rete` product/update values and the legacy package identifiers are derived
// from `client/build-identity.json`.
//
// Usage:
//   node scripts/mobile/white-label-config.mjs gradle-properties [--plan PATH] [--base-identity PATH]
//   node scripts/mobile/white-label-config.mjs xcode-args [--plan PATH] [--base-identity PATH] [--stage-root IOS_DIR]
//   node scripts/mobile/white-label-config.mjs value --field NAME [--plan PATH] [--base-identity PATH]
//
// Environment settings use RETE_* primary names with one-major legacy
// AIRHAND_* fallback; blank values fall back to the legacy name.
// If --plan is omitted, RETE_WHITE_LABEL_PLAN is used when present, then
// legacy AIRHAND_WHITE_LABEL_PLAN.
// If --base-identity is omitted, RETE_BUILD_IDENTITY is used when present,
// then legacy AIRHAND_BUILD_IDENTITY, then the checked-in
// client/build-identity.json.
import { spawnSync } from "node:child_process";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isIPv6 } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PLAN_ENV = "RETE_WHITE_LABEL_PLAN";
export const ROOT_ENV = "RETE_WHITE_LABEL_ROOT";
export const ASSETS_ENV = "RETE_WHITE_LABEL_ASSETS_DIR";
export const BASE_IDENTITY_ENV = "RETE_BUILD_IDENTITY";
export const PROFILE_ENV = "RETE_PROFILE";
export const BUILD_PROFILE_ENV = "RETE_BUILD_PROFILE";
export const LEGACY_PLAN_ENV = "AIRHAND_WHITE_LABEL_PLAN";
export const LEGACY_ROOT_ENV = "AIRHAND_WHITE_LABEL_ROOT";
export const LEGACY_ASSETS_ENV = "AIRHAND_WHITE_LABEL_ASSETS_DIR";
export const LEGACY_BASE_IDENTITY_ENV = "AIRHAND_BUILD_IDENTITY";
export const LEGACY_PROFILE_ENV = "AIRHAND_PROFILE";
export const LEGACY_BUILD_PROFILE_ENV = "AIRHAND_BUILD_PROFILE";

export const BASE_PROFILES = Object.freeze(["full", "controller", "agent"]);

export const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
);

export const DEFAULT_BASE_IDENTITY_RELATIVE = "client/build-identity.json";
export const BASE_IDENTITY_SCHEMA_VERSION = 1;
export const MAX_BASE_IDENTITY_BYTES = 64 * 1024;

const BASE_IDENTITY_FIELDS = [
  "schema_version",
  "product_name",
  "bundle_id",
  "application_id",
  "data_path",
  "service_identifier",
  "virtual_device_identifier",
  "default_server",
  "update_channel_prefix",
  "update_asset_name",
];
const BASE_IDENTITY_FIELD_SET = new Set(BASE_IDENTITY_FIELDS);

export const ASSET_DEFAULTS = Object.freeze({
  iconBackground: "#FFFFFF",
  logoName: "Logo",
  appIconName: "AppIcon",
  whiteLabelLogoName: "WhiteLabelLogo",
  whiteLabelAppIconName: "WhiteLabelIcon",
  whiteLabelIconResource: "@mipmap/ic_launcher_white_label",
});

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

const BASE_ASSET_PLACEHOLDERS = ["{version}", "{target}", "{profile}"];
const PLAN_ASSET_PLACEHOLDERS = [
  "{brand}",
  "{profile}",
  "{version}",
  "{target}",
];
const PLAN_PROFILES = ["full", "controller", "agent", "relay", "web-console"];
const UPDATE_CHANNEL_BASES = ["stable", "prerelease"];
const RESERVED_BRAND_IDS = new Set(["airhand", "rete", "base", "default"]);

function fail(message) {
  throw new Error(message);
}

function failBaseIdentity(message, source = null) {
  fail(
    `invalid base build identity${source ? ` ${source}` : ""}: ${message}`,
  );
}

function readEnvValue(env, name) {
  const value = env?.[name];
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/**
 * Resolves one setting with RETE_* primary and one-major legacy AIRHAND_*
 * fallback. Blank primary values are ignored.
 */
export function resolveEnvValue(env, primary, legacy) {
  return readEnvValue(env, primary) ?? readEnvValue(env, legacy) ?? undefined;
}

/**
 * Resolves the base mobile update profile from RETE_PROFILE and
 * RETE_BUILD_PROFILE, falling back to legacy AIRHAND_PROFILE and
 * AIRHAND_BUILD_PROFILE. Blank values are unset; unknown values and
 * conflicting inputs fail closed instead of silently mixing release assets.
 */
export function resolveBaseProfile(env = process.env) {
  const validate = (name, value) => {
    if (!BASE_PROFILES.includes(value)) {
      fail(
        `invalid build profile in ${name}: ${value} (expected one of ${BASE_PROFILES.join(", ")})`,
      );
    }
    return value;
  };
  const resolveOne = (primaryName, legacyName) => {
    const primaryRaw = readEnvValue(env, primaryName);
    if (primaryRaw !== null) {
      return { name: primaryName, value: validate(primaryName, primaryRaw) };
    }
    const legacyRaw = readEnvValue(env, legacyName);
    if (legacyRaw !== null) {
      return { name: legacyName, value: validate(legacyName, legacyRaw) };
    }
    return null;
  };
  const primary = resolveOne(PROFILE_ENV, LEGACY_PROFILE_ENV);
  const build = resolveOne(BUILD_PROFILE_ENV, LEGACY_BUILD_PROFILE_ENV);
  if (primary !== null && build !== null && primary.value !== build.value) {
    fail(`${primary.name}=${primary.value} conflicts with ${build.name}=${build.value}`);
  }
  return primary?.value ?? build?.value ?? "full";
}

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const XCODE_VARIABLE_EXPANSION_RE = /\$[({]/;
const ANDROID_RESOURCE_REFERENCE_RE = /^\s*[@?]/;

function canonicalPath(value) {
  try {
    return realpathSync(value);
  } catch {
    return path.resolve(value);
  }
}

/**
 * True when this module is the Node entrypoint, resolving symlinked script
 * paths (Node loads the realpath while argv[1] keeps the symlink path).
 */
export function isMainModule(
  argv1 = process.argv[1],
  moduleUrl = import.meta.url,
) {
  if (typeof argv1 !== "string" || argv1 === "") return false;
  return canonicalPath(argv1) === canonicalPath(fileURLToPath(moduleUrl));
}

/** Mobile staging copies icon bytes into `.png` slots; require PNG content. */
function requirePngAsset(filePath, label) {
  let header;
  try {
    const fd = openSync(filePath, "r");
    try {
      header = Buffer.alloc(PNG_SIGNATURE.length);
      const bytesRead = readSync(fd, header, 0, header.length, 0);
      header = header.subarray(0, bytesRead);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    fail(
      `cannot read white-label ${label} asset ${filePath}: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (!header.equals(PNG_SIGNATURE)) {
    fail(
      `white-label ${label} asset must be a PNG image for mobile builds: ${filePath}`,
    );
  }
}

function requireNoXcodeExpansion(value, label) {
  if (XCODE_VARIABLE_EXPANSION_RE.test(value)) {
    fail(
      `${label} must not contain xcodebuild variable expansion syntax (such as $(VAR) or \${VAR})`,
    );
  }
}

function requireNoAndroidResourceReference(value, label) {
  if (ANDROID_RESOURCE_REFERENCE_RE.test(value)) {
    fail(`${label} must not start with @ or ? (Android resource reference)`);
  }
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

function isWindowsReservedName(value) {
  const base = value.split(".")[0].toUpperCase();
  return (
    ["CON", "PRN", "AUX", "NUL"].includes(base) ||
    /^(COM|LPT)[1-9]$/.test(base)
  );
}

function requireBaseString(raw, field, source) {
  const value = raw[field];
  if (typeof value !== "string" || value.trim() === "") {
    failBaseIdentity(`field ${field} is missing or empty`, source);
  }
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    failBaseIdentity(`field ${field} contains a control character`, source);
  }
  return value;
}

function validateBaseProductName(value, source) {
  if ([...value].length > 64) {
    failBaseIdentity("field product_name is too long", source);
  }
  if (value.trim() !== value) {
    failBaseIdentity(
      "field product_name must not have leading or trailing whitespace",
      source,
    );
  }
}

function validateBaseReverseDns(field, value, source) {
  if (value.length > 155) {
    failBaseIdentity(`field ${field} is too long`, source);
  }
  const segments = value.split(".");
  const valid =
    segments.length >= 2 &&
    segments.every((segment) => /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(segment));
  if (!valid) {
    failBaseIdentity(
      `field ${field} must be a reverse-DNS identifier: ${value}`,
      source,
    );
  }
}

function validateBaseSingleName(field, value, maxLength, source) {
  if (value.length > maxLength) {
    failBaseIdentity(`field ${field} is too long`, source);
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value) ||
    value.endsWith(".")
  ) {
    failBaseIdentity(`field ${field} has an invalid format: ${value}`, source);
  }
  if (isWindowsReservedName(value)) {
    failBaseIdentity(`field ${field} uses a reserved device name: ${value}`, source);
  }
}

function validateBasePort(port, source) {
  if (!/^[0-9]+$/.test(port)) {
    failBaseIdentity("field default_server has an invalid port", source);
  }
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    failBaseIdentity("field default_server has an invalid port", source);
  }
}

function validateBaseServerHost(host, source) {
  if (host.length > 253) {
    failBaseIdentity("field default_server host is too long", source);
  }
  const valid =
    host.length > 0 &&
    host.split(".").every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
    );
  if (!valid) {
    failBaseIdentity(`field default_server has an invalid host: ${host}`, source);
  }
}

function validateBaseDefaultServer(value, source) {
  if (value.length > 255) {
    failBaseIdentity("field default_server is too long", source);
  }
  if (/[\u0000-\u0020\u007f/?#@]/.test(value)) {
    failBaseIdentity(
      `field default_server has an invalid format: ${value}`,
      source,
    );
  }
  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close === -1) {
      failBaseIdentity(
        `field default_server has an invalid format: ${value}`,
        source,
      );
    }
    const host = value.slice(1, close);
    const after = value.slice(close + 1);
    if (!host) {
      failBaseIdentity("field default_server is missing a host", source);
    }
    if (!isIPv6(host)) {
      failBaseIdentity(
        `field default_server has an invalid IPv6 host: ${host}`,
        source,
      );
    }
    if (!after) return;
    if (!after.startsWith(":")) {
      failBaseIdentity(
        `field default_server has an invalid format: ${value}`,
        source,
      );
    }
    validateBasePort(after.slice(1), source);
    return;
  }
  if ((value.match(/:/g) ?? []).length > 1) {
    failBaseIdentity(
      `field default_server has an invalid format: ${value}`,
      source,
    );
  }
  const colon = value.lastIndexOf(":");
  const host = colon === -1 ? value : value.slice(0, colon);
  const port = colon === -1 ? null : value.slice(colon + 1);
  if (!host) {
    failBaseIdentity("field default_server is missing a host", source);
  }
  if (port !== null) validateBasePort(port, source);
  validateBaseServerHost(host, source);
}

function validateBaseChannelPrefix(value, source) {
  if (value.length > 32) {
    failBaseIdentity("field update_channel_prefix is too long", source);
  }
  if (value !== "stable" && value !== "prerelease") {
    failBaseIdentity(
      `field update_channel_prefix must be stable or prerelease: ${value}`,
      source,
    );
  }
}

function validateBaseAssetTemplate(value, source) {
  if (value.length > 128) {
    failBaseIdentity("field update_asset_name is too long", source);
  }
  if (value.includes("/") || value.includes("\\")) {
    failBaseIdentity(
      `field update_asset_name has an invalid format: ${value}`,
      source,
    );
  }
  const seen = new Set();
  let index = 0;
  let previousEnd = null;
  while (index < value.length) {
    const ch = value[index];
    if (ch === "{") {
      const end = value.indexOf("}", index);
      if (end === -1) {
        failBaseIdentity(
          `field update_asset_name has an invalid format: ${value}`,
          source,
        );
      }
      const placeholder = value.slice(index, end + 1);
      if (!BASE_ASSET_PLACEHOLDERS.includes(placeholder)) {
        failBaseIdentity(
          `field update_asset_name uses an unknown placeholder: ${placeholder}`,
          source,
        );
      }
      if (seen.has(placeholder)) {
        failBaseIdentity(
          `field update_asset_name repeats a placeholder: ${placeholder}`,
          source,
        );
      }
      const placeholderEnd = end + 1;
      if (previousEnd === index) {
        failBaseIdentity(
          "field update_asset_name has adjacent placeholders",
          source,
        );
      }
      if (placeholder === "{profile}") {
        const beforeOk =
          index === 0 || value[index - 1] === "_" || value[index - 1] === ".";
        const afterOk =
          placeholderEnd === value.length ||
          value[placeholderEnd] === "_" ||
          value[placeholderEnd] === ".";
        if (!beforeOk || !afterOk) {
          failBaseIdentity(
            `field update_asset_name placeholder {profile} must be separated by ".", "_", or a name boundary: ${value}`,
            source,
          );
        }
      }
      seen.add(placeholder);
      index = placeholderEnd;
      previousEnd = placeholderEnd;
    } else if (/[A-Za-z0-9._-]/.test(ch)) {
      index += 1;
    } else {
      failBaseIdentity(
        `field update_asset_name has an invalid format: ${value}`,
        source,
      );
    }
  }
  if (!seen.has("{version}")) {
    failBaseIdentity("field update_asset_name must include {version}", source);
  }
  if (!seen.has("{target}")) {
    failBaseIdentity("field update_asset_name must include {target}", source);
  }
}

/**
 * Derives the iOS bundle identifier from the base desktop bundle identifier by
 * replacing its final label with `ios` (for example `app.airhand.client` ->
 * `app.airhand.ios`), preserving the legacy D1 base `app.airhand.ios` identifier.
 */
export function deriveIosBundleId(bundleId) {
  const segments = bundleId.split(".");
  if (segments.length >= 2) {
    segments[segments.length - 1] = "ios";
    return segments.join(".");
  }
  return `${bundleId}.ios`;
}

/** Validates one base build identity document (strict W3 schema). */
export function validateBaseIdentity(raw, source = null, profile = "full") {
  if (!BASE_PROFILES.includes(profile)) {
    failBaseIdentity(
      `field profile must be one of ${BASE_PROFILES.join(", ")}: ${profile}`,
      source,
    );
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    failBaseIdentity("must be a JSON object", source);
  }
  const unknown = Object.keys(raw).filter((key) => !BASE_IDENTITY_FIELD_SET.has(key));
  if (unknown.length > 0) {
    failBaseIdentity(`unknown field(s): ${unknown.join(", ")}`, source);
  }
  if (!Number.isInteger(raw.schema_version)) {
    failBaseIdentity("field schema_version must be an integer", source);
  }
  if (raw.schema_version !== BASE_IDENTITY_SCHEMA_VERSION) {
    failBaseIdentity(
      `field schema_version must be ${BASE_IDENTITY_SCHEMA_VERSION} (got ${raw.schema_version})`,
      source,
    );
  }
  const productName = requireBaseString(raw, "product_name", source);
  const bundleId = requireBaseString(raw, "bundle_id", source);
  const applicationId = requireBaseString(raw, "application_id", source);
  const dataPath = requireBaseString(raw, "data_path", source);
  const serviceIdentifier = requireBaseString(raw, "service_identifier", source);
  const virtualDeviceIdentifier = requireBaseString(
    raw,
    "virtual_device_identifier",
    source,
  );
  const defaultServer = requireBaseString(raw, "default_server", source);
  const updateChannelPrefix = requireBaseString(
    raw,
    "update_channel_prefix",
    source,
  );
  const updateAssetName = requireBaseString(raw, "update_asset_name", source);

  validateBaseProductName(productName, source);
  validateBaseReverseDns("bundle_id", bundleId, source);
  validateBaseReverseDns("application_id", applicationId, source);
  validateBaseSingleName("data_path", dataPath, 64, source);
  validateBaseSingleName("service_identifier", serviceIdentifier, 128, source);
  validateBaseSingleName(
    "virtual_device_identifier",
    virtualDeviceIdentifier,
    128,
    source,
  );
  validateBaseDefaultServer(defaultServer, source);
  validateBaseChannelPrefix(updateChannelPrefix, source);
  validateBaseAssetTemplate(updateAssetName, source);

  return {
    brandId: "",
    profile,
    displayName: productName,
    bundleId,
    iosBundleId: deriveIosBundleId(bundleId),
    applicationId,
    dataPath,
    serviceIdentifier,
    virtualDeviceIdentifier,
    defaultServer,
    updateChannel: updateChannelPrefix,
    updateAssetName,
    updateSigningKeyId: "",
    ...ASSET_DEFAULTS,
  };
}

/** Resolves a raw base identity path, defaulting to client/build-identity.json. */
export function resolveBaseIdentityPath(raw, cwd = process.cwd(), repoRoot = REPO_ROOT) {
  const value = String(raw ?? "").trim();
  if (!value) {
    const fallback = path.join(repoRoot, DEFAULT_BASE_IDENTITY_RELATIVE);
    if (!existsSync(fallback)) {
      fail(`base build identity not found: ${fallback}`);
    }
    return fallback;
  }
  if (path.isAbsolute(value)) {
    if (!existsSync(value)) fail(`base build identity not found: ${value}`);
    return value;
  }
  for (const base of [cwd, repoRoot]) {
    const candidate = path.resolve(base, value);
    if (existsSync(candidate)) return candidate;
  }
  fail(`base build identity not found: ${value} (checked ${cwd} and ${repoRoot})`);
}

/** Loads and validates the base build identity document. */
export function loadBaseIdentity({
  rawPath = null,
  filePath = null,
  cwd = process.cwd(),
  repoRoot = REPO_ROOT,
  profile = null,
  env = process.env,
} = {}) {
  const resolvedProfile = profile ?? resolveBaseProfile(env);
  const resolvedPath =
    filePath !== null
      ? path.resolve(cwd, filePath)
      : resolveBaseIdentityPath(rawPath, cwd, repoRoot);
  let bytes;
  try {
    bytes = readFileSync(resolvedPath);
  } catch (error) {
    fail(
      `cannot read base build identity ${resolvedPath}: ${error instanceof Error ? error.message : error}`,
    );
  }
  if (bytes.length > MAX_BASE_IDENTITY_BYTES) {
    fail(`base build identity ${resolvedPath} is too large`);
  }
  const text = bytes.toString("utf8");
  if (text.trim() === "") {
    fail(`base build identity ${resolvedPath} is empty`);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    fail(
      `cannot parse base build identity ${resolvedPath}: ${error instanceof Error ? error.message : error}`,
    );
  }
  return validateBaseIdentity(raw, resolvedPath, resolvedProfile);
}

/** Checked-in base identity snapshot for the default repository setting. */
export const BASE = Object.freeze(
  loadBaseIdentity({ rawPath: null, cwd: REPO_ROOT, repoRoot: REPO_ROOT, env: {} }),
);

function validatePlanBrandId(value) {
  if (value.length > 32) {
    fail("white-label plan field brandId (brand_id) is too long");
  }
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)) {
    fail(
      `white-label plan field brandId (brand_id) must be lowercase letters, digits or hyphens and must not end with a hyphen: ${value}`,
    );
  }
  if (RESERVED_BRAND_IDS.has(value)) {
    fail(`white-label plan field brandId (brand_id) is reserved: ${value}`);
  }
}

function validatePlanProfile(value) {
  if (!PLAN_PROFILES.includes(value)) {
    fail(
      `white-label plan field profile must be one of ${PLAN_PROFILES.join(", ")}: ${value}`,
    );
  }
}

function validatePlanUpdateChannel(value, brandId, profile) {
  if (value.length > 128) {
    fail("white-label plan field updateChannel (update_channel) is too long");
  }
  const base = UPDATE_CHANNEL_BASES.find((prefix) =>
    value.startsWith(`${prefix}-`),
  );
  if (!base) {
    fail(
      `white-label plan field updateChannel (update_channel) must start with "stable-" or "prerelease-": ${value}`,
    );
  }
  const suffix = `-${profile}`;
  const rest = value.slice(base.length + 1);
  if (!rest.endsWith(suffix)) {
    fail(
      `white-label plan field updateChannel (update_channel) must end with "${suffix}": ${value}`,
    );
  }
  const channelBrand = rest.slice(0, -suffix.length);
  if (channelBrand !== brandId) {
    fail(
      `white-label plan field updateChannel (update_channel) must be "${base}-${brandId}-${profile}": ${value}`,
    );
  }
}

function validatePlanAssetTemplate(value) {
  if (value.length > 128) {
    fail("white-label plan field updateAssetName (update_asset_name) is too long");
  }
  if (value.includes("/") || value.includes("\\")) {
    fail(
      `white-label plan field updateAssetName (update_asset_name) has an invalid format: ${value}`,
    );
  }
  const seen = new Set();
  let index = 0;
  let previousEnd = null;
  while (index < value.length) {
    const ch = value[index];
    if (ch === "{") {
      const end = value.indexOf("}", index);
      if (end === -1) {
        fail(
          `white-label plan field updateAssetName (update_asset_name) has an invalid format: ${value}`,
        );
      }
      const placeholder = value.slice(index, end + 1);
      if (!PLAN_ASSET_PLACEHOLDERS.includes(placeholder)) {
        fail(
          `white-label plan field updateAssetName (update_asset_name) uses an unknown placeholder: ${placeholder}`,
        );
      }
      if (seen.has(placeholder)) {
        fail(
          `white-label plan field updateAssetName (update_asset_name) repeats a placeholder: ${placeholder}`,
        );
      }
      const placeholderEnd = end + 1;
      if (previousEnd === index) {
        fail(
          "white-label plan field updateAssetName (update_asset_name) has adjacent placeholders",
        );
      }
      if (placeholder === "{brand}" || placeholder === "{profile}") {
        const beforeOk =
          index === 0 || value[index - 1] === "_" || value[index - 1] === ".";
        const afterOk =
          placeholderEnd === value.length ||
          value[placeholderEnd] === "_" ||
          value[placeholderEnd] === ".";
        if (!beforeOk || !afterOk) {
          fail(
            `white-label plan field updateAssetName (update_asset_name) placeholder ${placeholder} must be separated by ".", "_", or a name boundary: ${value}`,
          );
        }
      }
      seen.add(placeholder);
      index = placeholderEnd;
      previousEnd = placeholderEnd;
    } else if (/[A-Za-z0-9._-]/.test(ch)) {
      index += 1;
    } else {
      fail(
        `white-label plan field updateAssetName (update_asset_name) has an invalid format: ${value}`,
      );
    }
  }
  for (const placeholder of PLAN_ASSET_PLACEHOLDERS) {
    if (!seen.has(placeholder)) {
      fail(
        `white-label plan field updateAssetName (update_asset_name) must include ${placeholder}`,
      );
    }
  }
}

/** Validates the fields used by platform builds in one emitted plan object. */
export function validatePlan(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    fail("white-label plan must be a JSON object");
  }
  const values = {};
  for (const [field, sourceField] of REQUIRED_STRING_FIELDS) {
    values[field] = requireScalarString(plan, field, sourceField);
    requireNoXcodeExpansion(
      values[field],
      `white-label plan field ${field} (${sourceField})`,
    );
  }
  validatePlanBrandId(values.brandId);
  validatePlanProfile(values.profile);
  validatePlanUpdateChannel(
    values.updateChannel,
    values.brandId,
    values.profile,
  );
  validatePlanAssetTemplate(values.updateAssetName);
  requireNoAndroidResourceReference(
    values.displayName,
    "white-label plan field displayName (display_name)",
  );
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
      : ASSET_DEFAULTS.iconBackground;
  if (!/^[0-9a-fA-F]{32}$/.test(values.updateSigningKeyId)) {
    fail("white-label plan field updateSigningKeyId must be 32 hex characters");
  }
  if (/^0{32}$/.test(values.updateSigningKeyId)) {
    fail(
      "white-label plan field updateSigningKeyId (update_signing_key_id) must not be all zeros",
    );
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
    const assetsDirEnv = resolveEnvValue(process.env, ASSETS_ENV, LEGACY_ASSETS_ENV);
    if (assetsDirEnv) {
      candidates.push(path.resolve(assetsDirEnv, file));
    }
    candidates.push(path.join(path.dirname(planPath), "assets", file));
  }
  const root =
    options.root ||
    resolveEnvValue(process.env, ROOT_ENV, LEGACY_ROOT_ENV) ||
    path.dirname(planPath);
  if (typeof assetPath === "string" && assetPath.trim() !== "") {
    candidates.push(path.resolve(root, assetPath));
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** Resolves one optional plan into base-defaulted platform identity values. */
export function resolveWhiteLabel({
  planPathRaw = null,
  baseIdentityPathRaw = null,
  baseIdentityPath = null,
  assetsDir = null,
  root = null,
  cwd = process.cwd(),
  repoRoot = REPO_ROOT,
  env = process.env,
} = {}) {
  const raw = planPathRaw ?? resolveEnvValue(process.env, PLAN_ENV, LEGACY_PLAN_ENV);
  if (!raw || !String(raw).trim()) {
    const rawBase =
      baseIdentityPathRaw ??
      baseIdentityPath ??
      resolveEnvValue(process.env, BASE_IDENTITY_ENV, LEGACY_BASE_IDENTITY_ENV);
    const base = loadBaseIdentity({ rawPath: rawBase, cwd, repoRoot, env });
    return {
      planned: false,
      ...base,
      iconPath: null,
      logoPath: null,
      assetsDir: null,
    };
  }
  const planPath = resolvePlanPath(raw, cwd, repoRoot);
  let plan;
  try {
    plan = JSON.parse(readFileSync(planPath, "utf8"));
  } catch (error) {
    fail(`cannot read white-label plan ${planPath}: ${error instanceof Error ? error.message : error}`);
  }
  const planValues = validatePlan(plan);
  const resolvedAssetsDir =
    assetsDir ||
    resolveEnvValue(process.env, ASSETS_ENV, LEGACY_ASSETS_ENV) ||
    path.join(path.dirname(planPath), "assets");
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
  requirePngAsset(iconPath, "icon");
  if (logoPath) requirePngAsset(logoPath, "logo");
  return {
    planned: true,
    ...planValues,
    iosBundleId: planValues.bundleId,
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
  requireNoAndroidResourceReference(
    resolved.displayName,
    "Android app_name displayName",
  );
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
    manifestIcon: resolved.iconPath ? ASSET_DEFAULTS.whiteLabelIconResource : "@mipmap/ic_launcher",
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

function iosAppResourceRoot(stageRoot) {
  const productDir = BASE.displayName;
  if (existsSync(path.join(stageRoot, productDir, "Assets.xcassets"))) {
    return path.join(stageRoot, productDir);
  }
  const legacy = path.join(stageRoot, "Airhand", "Assets.xcassets");
  if (existsSync(legacy)) return path.join(stageRoot, "Airhand");
  return path.join(stageRoot, productDir);
}

function stageIosAppIcon(iconPath, stageRoot) {
  requirePngAsset(iconPath, "icon");
  const targetDir = path.join(iosAppResourceRoot(stageRoot), "Assets.xcassets", "WhiteLabelIcon.appiconset");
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
  requirePngAsset(logoPath, "logo");
  const targetDir = path.join(iosAppResourceRoot(stageRoot), "Assets.xcassets", "WhiteLabelLogo.imageset");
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
    RETE_BUNDLE_ID: resolved.iosBundleId,
    RETE_DISPLAY_NAME: resolved.displayName,
    RETE_DATA_PATH: resolved.dataPath,
    RETE_BRAND_ID: resolved.brandId,
    RETE_LOGO_NAME: ASSET_DEFAULTS.logoName,
    ASSETCATALOG_COMPILER_APPICON_NAME: ASSET_DEFAULTS.appIconName,
    RETE_UPDATE_CHANNEL: resolved.updateChannel,
    RETE_UPDATE_PROFILE: resolved.profile || "full",
    RETE_UPDATE_ASSET_NAME: resolved.updateAssetName,
    RETE_UPDATE_SIGNING_KEY_ID: resolved.updateSigningKeyId,
    // Legacy setting names remain emitted for one major compatibility window.
    AIRHAND_BUNDLE_ID: resolved.iosBundleId,
    AIRHAND_DISPLAY_NAME: resolved.displayName,
    AIRHAND_DATA_PATH: resolved.dataPath,
    AIRHAND_BRAND_ID: resolved.brandId,
    AIRHAND_LOGO_NAME: ASSET_DEFAULTS.logoName,
    AIRHAND_UPDATE_CHANNEL: resolved.updateChannel,
    AIRHAND_UPDATE_PROFILE: resolved.profile || "full",
    AIRHAND_UPDATE_ASSET_NAME: resolved.updateAssetName,
    AIRHAND_UPDATE_SIGNING_KEY_ID: resolved.updateSigningKeyId,
  };
  if (resolved.planned) {
    if (stageRoot) {
      stageIosAppIcon(resolved.iconPath, stageRoot);
      settings.ASSETCATALOG_COMPILER_APPICON_NAME = ASSET_DEFAULTS.whiteLabelAppIconName;
      if (resolved.logoPath) {
        stageIosLogo(resolved.logoPath, stageRoot);
        settings.RETE_LOGO_NAME = ASSET_DEFAULTS.whiteLabelLogoName;
        settings.AIRHAND_LOGO_NAME = ASSET_DEFAULTS.whiteLabelLogoName;
      }
    }
  }
  for (const [key, value] of Object.entries(settings)) {
    if (typeof value !== "string") {
      fail(`xcode build setting ${key} must be a string`);
    }
    if (/[\u0000-\u001f\u007f]/.test(value)) {
      fail(`xcode build setting ${key} contains a control character`);
    }
    requireNoXcodeExpansion(value, `xcode build setting ${key}`);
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
  if (!(field in resolved)) fail(`unknown plan field: ${field}`);
  return resolved[field] ?? "";
}

const USAGE =
  "usage: white-label-config.mjs <gradle-properties|xcode-args|value> [--plan PATH] [--base-identity PATH] [--stage-root IOS_DIR] [--field NAME] [--assets-dir DIR] [--root DIR]";

const CLI_VALUE_OPTIONS = new Map([
  ["--plan", "plan"],
  ["--base-identity", "baseIdentity"],
  ["--stage-root", "stageRoot"],
  ["--assets-dir", "assetsDir"],
  ["--root", "root"],
  ["--field", "field"],
]);

function failUsage(message) {
  fail(`${message}\n${USAGE}`);
}

function parseCli(argv) {
  const args = [...argv];
  const command = args.shift() ?? "";
  const options = {};
  while (args.length > 0) {
    const arg = args.shift();
    const option = CLI_VALUE_OPTIONS.get(arg);
    if (!option) fail(`unknown option: ${arg}`);
    if (args.length === 0 || args[0].startsWith("--")) {
      failUsage(`missing value for ${arg}`);
    }
    const value = args.shift();
    if (value.trim() === "") {
      failUsage(`blank value for ${arg}`);
    }
    options[option] = value;
  }
  return { command, options };
}

export function main(argv = process.argv.slice(2)) {
  const { command, options } = parseCli(argv);
  if (!command) {
    fail(USAGE);
  }
  const planPathRaw =
    options.plan ?? resolveEnvValue(process.env, PLAN_ENV, LEGACY_PLAN_ENV) ?? null;
  const baseIdentityPathRaw =
    options.baseIdentity ??
    resolveEnvValue(process.env, BASE_IDENTITY_ENV, LEGACY_BASE_IDENTITY_ENV) ??
    null;
  const resolved = resolveWhiteLabel({
    planPathRaw,
    baseIdentityPathRaw,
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

if (isMainModule()) {
  try {
    main();
  } catch (error) {
    console.error(`white-label config: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
