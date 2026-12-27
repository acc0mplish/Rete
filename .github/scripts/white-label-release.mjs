// Per-brand white-label desktop release matrix and asset-name helper.
//
// P3 scope: desktop Windows/macOS/Linux with the `full` and `controller`
// profiles first (mobile later). A repository variable
// `RETE_WHITE_LABEL_BRANDS` carries a JSON array of brand entries. Each entry
// is either a config path string or an object:
//
//   {
//     "config": "brands/acme/white-label.json",
//     "repository": "owner/acme-releases", // optional; defaults to current repo
//     "root": "brands/acme"                // optional; defaults to config dir
//   }
//
// The config file is the same single M4 white-label build setting. The
// release workflow builds the desktop artifacts per brand/profile, signs the
// brand manifest with the brand's P-256 key (P7 secret naming convention) and
// publishes it to the brand's release repository. Brand signing key material
// is never stored in this repository; only the public key is read from a
// repository variable.
//
// Secret/variable naming convention (brand_key = brand_id uppercased with
// non-alphanumeric characters replaced by `_`):
//   Variable: RETE_WHITE_LABEL_UPDATE_PUBLIC_KEY_<BRAND_KEY>
//   Secret:   RETE_WHITE_LABEL_UPDATE_PRIVATE_KEY_<BRAND_KEY>
//   Optional cross-repo publish token secret: RETE_WHITE_LABEL_RELEASE_TOKEN

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { baseBuildIdentity, renderAssetName } from "./sign-update.mjs";

export const BRAND_PROFILES = Object.freeze(["full", "controller"]);
export const BRAND_CONFIG_KEYS = Object.freeze(["config", "repository", "root"]);
export const WINDOWS_TARGET = "windows-x64-setup.exe";
export const LINUX_ARCHES = Object.freeze([
  { arch: "x64", runner: "ubuntu-24.04" },
  { arch: "arm64", runner: "ubuntu-24.04-arm" },
]);
export const MACOS_ARCHES = Object.freeze([
  { arch: "arm64", target: "aarch64-apple-darwin" },
  { arch: "x64", target: "x86_64-apple-darwin" },
]);

export function brandKey(brandId) {
  const key = String(brandId).toUpperCase().replace(/[^A-Z0-9]/g, "_");
  if (!key) throw new Error("Invalid brand ID for secret naming");
  return key;
}

function validateBrandId(value) {
  if (typeof value !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(value)) {
    throw new Error(`Invalid white-label brand_id: ${JSON.stringify(value)}`);
  }
  if (["base", "default", String(baseBuildIdentity.data_path).toLowerCase()].includes(value)) {
    throw new Error(`Reserved white-label brand_id: ${value}`);
  }
  return value;
}

function validateRepository(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "";
  const text = String(value).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(text)) {
    throw new Error(`Invalid white-label release repository: ${text}`);
  }
  return text;
}

function validateConfigPath(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("White-label entry is missing a config path");
  }
  const normalized = value.trim().replaceAll("\\", "/");
  if (path.isAbsolute(normalized) || normalized.split("/").includes("..")) {
    throw new Error(`White-label config path must stay inside the repository: ${value}`);
  }
  return normalized;
}

export function readBrandConfig(configPath, root = process.cwd()) {
  const fullPath = path.resolve(root, configPath);
  if (!existsSync(fullPath)) {
    throw new Error(`White-label config not found: ${configPath}`);
  }
  const stats = readFileSync(fullPath, "utf8");
  if (stats.length > 64 * 1024) {
    throw new Error(`White-label config is too large: ${configPath}`);
  }
  let config;
  try {
    config = JSON.parse(stats);
  } catch (error) {
    throw new Error(`Invalid white-label config JSON ${configPath}: ${error.message}`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`White-label config must be a JSON object: ${configPath}`);
  }
  if (config.schema_version !== 1) {
    throw new Error(`Unsupported white-label schema_version in ${configPath}`);
  }
  const brandId = validateBrandId(config.brand_id);
  if (!BRAND_PROFILES.includes(config.profile)) {
    throw new Error(
      `White-label P3 desktop scope supports profiles ${BRAND_PROFILES.join(", ")}; got ${JSON.stringify(config.profile)} in ${configPath}`,
    );
  }
  const channelMatch =
    typeof config.update_channel === "string"
      ? /^(stable|prerelease)-(.+)$/.exec(config.update_channel)
      : null;
  if (!channelMatch || channelMatch[2] !== `${brandId}-${config.profile}`) {
    throw new Error(
      `White-label update_channel must be {stable|prerelease}-${brandId}-${config.profile} in ${configPath}`,
    );
  }
  if (typeof config.update_asset_name !== "string" || !config.update_asset_name) {
    throw new Error(`White-label update_asset_name is missing in ${configPath}`);
  }
  for (const placeholder of ["{brand}", "{profile}", "{version}", "{target}"]) {
    if (config.update_asset_name.split(placeholder).length !== 2) {
      throw new Error(`White-label update_asset_name must contain ${placeholder} exactly once`);
    }
  }
  return {
    brandId,
    profile: config.profile,
    updateChannel: config.update_channel,
    updateAssetName: config.update_asset_name,
    raw: config,
  };
}

export function parseBrandRegistry(raw, { root = process.cwd() } = {}) {
  const text = raw === undefined || raw === null ? "" : String(raw).trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`RETE_WHITE_LABEL_BRANDS must be JSON: ${error.message}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error("RETE_WHITE_LABEL_BRANDS must be a JSON array");
  }
  const entries = [];
  const seen = new Set();
  for (const [index, item] of parsed.entries()) {
    let configPath;
    let repository = "";
    let entryRoot = "";
    if (typeof item === "string") {
      configPath = validateConfigPath(item);
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      for (const key of Object.keys(item)) {
        if (!BRAND_CONFIG_KEYS.includes(key)) {
          throw new Error(`Unknown white-label registry key ${key} at index ${index}`);
        }
      }
      configPath = validateConfigPath(item.config);
      repository = validateRepository(item.repository);
      if (item.root !== undefined && item.root !== null && String(item.root).trim() !== "") {
        entryRoot = validateConfigPath(String(item.root));
      }
    } else {
      throw new Error(`White-label registry entry ${index} must be a config path or object`);
    }
    const config = readBrandConfig(configPath, root);
    const entryId = `${config.brandId}-${config.profile}`;
    if (seen.has(entryId)) {
      throw new Error(`Duplicate white-label brand/profile entry: ${entryId}`);
    }
    seen.add(entryId);
    entries.push({
      entry_id: entryId,
      brand: config.brandId,
      brand_key: brandKey(config.brandId),
      profile: config.profile,
      config: configPath,
      root: entryRoot || path.posix.dirname(configPath),
      repository,
      update_channel: config.updateChannel,
      update_asset_name: config.updateAssetName,
    });
  }
  return entries;
}

function placeholderEntry() {
  return {
    entry_id: "none",
    brand: "__none__",
    brand_key: "NONE",
    profile: "full",
    config: "",
    root: "",
    repository: "",
    update_channel: "",
    update_asset_name: "",
  };
}

export function matrixForPlatform(entries, platform) {
  if (!entries.length) return { include: [placeholderEntry()] };
  const rows = [];
  for (const entry of entries) {
    if (platform === "windows") {
      rows.push({
        ...entry,
        platform,
        arch: "x64",
        runner: "windows-latest",
        tauri_target: "",
        target: WINDOWS_TARGET,
      });
    } else if (platform === "linux") {
      for (const { arch, runner } of LINUX_ARCHES) {
        rows.push({
          ...entry,
          platform,
          arch,
          runner,
          tauri_target: "",
          target: `linux-${arch}.deb`,
        });
      }
    } else if (platform === "macos") {
      for (const { arch, target } of MACOS_ARCHES) {
        rows.push({
          ...entry,
          platform,
          arch,
          runner: "xcode-27",
          tauri_target: target,
          target: `macos-${arch}.dmg`,
        });
      }
    } else {
      throw new Error(`Unsupported white-label release platform: ${platform}`);
    }
  }
  return { include: rows };
}

export function publishMatrix(entries) {
  return { include: entries.length ? entries : [placeholderEntry()] };
}

export function githubOutputs(entries) {
  const has = entries.length > 0 ? "true" : "false";
  return {
    has_white_label_brands: has,
    white_label_windows: JSON.stringify(matrixForPlatform(entries, "windows")),
    white_label_linux: JSON.stringify(matrixForPlatform(entries, "linux")),
    white_label_macos: JSON.stringify(matrixForPlatform(entries, "macos")),
    white_label_publish: JSON.stringify(publishMatrix(entries)),
  };
}

export function renderBrandAsset(configPath, version, target, { root = process.cwd() } = {}) {
  const config = readBrandConfig(configPath, root);
  return renderAssetName(config.updateAssetName, {
    brand: config.brandId,
    profile: config.profile,
    version,
    target,
  });
}

function parseFlags(args) {
  const values = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (!flag?.startsWith("--") || value === undefined) {
      throw new Error(`Invalid arguments near ${flag ?? "<end>"}`);
    }
    values.set(flag.slice(2), value);
  }
  return values;
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "prepare") {
    const entries = parseBrandRegistry(process.env.RETE_WHITE_LABEL_BRANDS ?? "");
    const outputs = githubOutputs(entries);
    const outPath = rest[1];
    const text = Object.entries(outputs).map(([key, value]) => `${key}=${value}`).join("\n") + "\n";
    if (rest[0] === "--out" && outPath) {
      // Append so other prepare steps keep their outputs.
      appendFileSync(outPath, text);
    } else {
      process.stdout.write(text);
    }
    return;
  }
  if (command === "asset-name") {
    const flags = parseFlags(rest);
    for (const required of ["config", "version", "target"]) {
      if (!flags.get(required)) throw new Error(`asset-name requires --${required}`);
    }
    process.stdout.write(
      `${renderBrandAsset(flags.get("config"), flags.get("version"), flags.get("target"))}\n`,
    );
    return;
  }
  throw new Error("Usage: white-label-release.mjs prepare [--out <file>] | asset-name --config <path> --version <v> --target <suffix>");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(`white-label-release: ${error instanceof Error ? error.message : error}`);
    process.exit(1);
  }
}
