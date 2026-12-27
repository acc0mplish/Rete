// The clients verify the UTF-8 bytes of payload, never a re-serialization of the JSON.
// Only the publish step needs the private key. Never use the Android signing key here.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// The base desktop build identity is the single source for base update asset names.
export const baseBuildIdentity = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../client/build-identity.json", import.meta.url)), "utf8"),
);
if (
  !baseBuildIdentity ||
  baseBuildIdentity.schema_version !== 1 ||
  typeof baseBuildIdentity.update_asset_name !== "string" ||
  !baseBuildIdentity.update_asset_name
) {
  throw new Error("Invalid base build identity");
}

const platforms = [
  "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
  "linux-x64.deb", "linux-arm64.deb", "android.apk",
];
// P3 white-label desktop release scope: Windows/macOS/Linux first (mobile later).
export const DESKTOP_PLATFORMS = Object.freeze(platforms.filter((p) => p !== "android.apk"));

// Signed manifest contract (M2 decisions D6/appendix E): canonical Rete names only.
export const PRIMARY_MANIFEST_NAME = "Rete-update.json";
export const PRIMARY_MANIFEST_FORMAT = "rete-update-v1";

// Base desktop/mobile release profiles. New releases publish the
// profile-qualified Rete asset name.
export const BASE_PROFILES = ["full", "controller", "agent"];

export function resolveBaseProfile(raw) {
  const value = raw === undefined || raw === null || String(raw).trim() === ""
    ? "full"
    : String(raw).trim();
  if (!BASE_PROFILES.includes(value)) {
    throw new Error(`Invalid base build profile: ${value}`);
  }
  return value;
}

function isBlankEnv(value) {
  return value === undefined || value === null || String(value).trim() === "";
}

// Build/signing/update setting contract (M2 decision A): settings use RETE_* names.
export function resolveEnvValue(env, name) {
  if (isBlankEnv(env?.[name])) return undefined;
  return String(env[name]);
}

function resolveProfileEnv(env, name) {
  if (!isBlankEnv(env?.[name])) {
    return { name, value: resolveBaseProfile(env[name]) };
  }
  return null;
}

// Resolves RETE_PROFILE / RETE_BUILD_PROFILE with the same invalid/conflict
// rules as the desktop and mobile build wrappers. Blank values are unset.
export function resolveBaseProfileFromEnv(env = process.env) {
  const primary = resolveProfileEnv(env, "RETE_PROFILE");
  const build = resolveProfileEnv(env, "RETE_BUILD_PROFILE");
  if (primary !== null && build !== null && primary.value !== build.value) {
    throw new Error(`${primary.name}=${primary.value} conflicts with ${build.name}=${build.value}`);
  }
  return primary?.value ?? build?.value ?? "full";
}

function publicKey(key) {
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails.namedCurve !== "prime256v1") {
    throw new Error("Expected a P-256 update signing key");
  }
  return key.export({ format: "der", type: "spki" }).toString("base64");
}

// Brand update key ID contract (matches client/src-tauri/src/update/brand.rs):
// first 16 bytes of SHA-256 over the raw uncompressed SEC1 point (0x04 || x || y).
export function keyIdFromPublicKey(base64Spki) {
  const der = Buffer.from(base64Spki, "base64");
  const key = createPublicKey({ key: der, format: "der", type: "spki" });
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    throw new Error("Expected a P-256 update signing key");
  }
  const { x, y } = key.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(x, "base64url"),
    Buffer.from(y, "base64url"),
  ]);
  if (point.length !== 65) throw new Error("Expected an uncompressed P-256 public key");
  return createHash("sha256").update(point).digest().subarray(0, 16).toString("hex");
}

function renderTemplate(template, placeholders) {
  if (typeof template !== "string" || !template || template.length > 128 ||
      !/^[A-Za-z0-9._{}-]+$/.test(template)) {
    throw new Error("Invalid update asset template");
  }
  for (const token of ["{brand}", "{profile}"]) {
    const index = template.indexOf(token);
    if (index === -1) continue;
    const beforeOk = index === 0 || template[index - 1] === "_" || template[index - 1] === ".";
    const after = index + token.length;
    const afterOk = after === template.length || template[after] === "_" || template[after] === ".";
    if (!beforeOk || !afterOk) {
      throw new Error(`Update asset placeholder ${token} is ambiguously bounded`);
    }
  }
  let name = template;
  for (const [token, value] of Object.entries(placeholders)) {
    if (typeof value !== "string" || !/^[A-Za-z0-9._-]+$/.test(value) ||
        value === "." || value === "..") {
      throw new Error(`Invalid update asset component for ${token}`);
    }
    if (name.split(token).length !== 2) {
      throw new Error(`Update asset template must contain ${token} exactly once`);
    }
    name = name.replace(token, value);
  }
  if (/[{}]/.test(name) || !/^[A-Za-z0-9._-]+$/.test(name)) {
    throw new Error("Invalid rendered update asset name");
  }
  return name;
}

export function renderAssetName(template, fields) {
  return renderTemplate(template, {
    "{brand}": fields.brand, "{profile}": fields.profile,
    "{version}": fields.version, "{target}": fields.target,
  });
}

function renderBaseTemplate(template, version, target, profile) {
  const placeholders = { "{version}": version, "{target}": target };
  if (template.includes("{profile}")) {
    placeholders["{profile}"] = profile;
  }
  return renderTemplate(template, placeholders);
}

export function renderBaseAssetName(version, target, profile = "full") {
  const baseProfile = resolveBaseProfile(profile);
  return renderBaseTemplate(baseBuildIdentity.update_asset_name, version, target, baseProfile);
}

// White-label build setting fields used to bind a signed manifest to one brand.
export function brandOptions(config, base64Spki) {
  if (!config || config.schema_version !== 1) throw new Error("Unsupported white-label schema");
  for (const field of ["brand_id", "profile", "update_channel", "update_asset_name", "update_signing_key_id"]) {
    if (typeof config[field] !== "string" || !config[field]) {
      throw new Error(`Invalid white-label field: ${field}`);
    }
  }
  const expectedChannels = [
    `stable-${config.brand_id}-${config.profile}`,
    `prerelease-${config.brand_id}-${config.profile}`,
  ];
  if (!expectedChannels.includes(config.update_channel)) {
    throw new Error("White-label update_channel must bind brand_id and profile");
  }
  const signingKeyId = keyIdFromPublicKey(base64Spki);
  if (config.update_signing_key_id.toLowerCase() !== signingKeyId) {
    throw new Error("White-label update_signing_key_id does not match RETE_UPDATE_PUBLIC_KEY");
  }
  return {
    brand_id: config.brand_id,
    profile: config.profile,
    channel: config.update_channel,
    asset_template: config.update_asset_name,
    signing_key_id: signingKeyId,
  };
}

export function manifest(
  repo, version, privateKey, readAsset, brand = undefined, baseProfile = "full",
  platformList = platforms,
) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version)) {
    throw new Error("Invalid update repository or version");
  }
  const assets = {};
  for (const platform of platformList) {
    if (brand) {
      const name = renderAssetName(brand.asset_template, {
        brand: brand.brand_id, profile: brand.profile, version, target: platform,
      });
      const file = readAsset(name);
      if (!file.length || file.length > 512 * 1024 * 1024) throw new Error(`Invalid size: ${name}`);
      assets[name] = { size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
      continue;
    }
    const name = renderBaseAssetName(version, platform, baseProfile);
    const file = readAsset(name);
    if (!file.length || file.length > 512 * 1024 * 1024) throw new Error(`Invalid size: ${name}`);
    assets[name] = { size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
  }
  const payload = brand
    ? JSON.stringify({
      format: PRIMARY_MANIFEST_FORMAT, repo, version, prerelease: version.includes("-"),
      brand_id: brand.brand_id, profile: brand.profile, channel: brand.channel,
      signing_key_id: brand.signing_key_id, assets,
    })
    : JSON.stringify({
      format: PRIMARY_MANIFEST_FORMAT, repo, version, prerelease: version.includes("-"), assets,
    });
  const signature = sign("sha256", Buffer.from(payload), privateKey);
  if (!verify("sha256", Buffer.from(payload), createPublicKey(privateKey), signature)) {
    throw new Error("Could not verify the update signature");
  }
  return { payload, signature: signature.toString("base64") };
}

// Builds the canonical Rete update manifest.
export function manifestDocument(
  repo, version, privateKey, readAsset, brand = undefined, baseProfile = "full",
  platformList = platforms,
) {
  const document = manifest(repo, version, privateKey, readAsset, brand, baseProfile, platformList);
  return { filename: PRIMARY_MANIFEST_NAME, ...document };
}

function writeManifest(path, document) {
  writeFileSync(
    join(path, document.filename),
    JSON.stringify({ payload: document.payload, signature: document.signature }) + "\n",
    { flag: "wx" },
  );
}

function main() {
  const [command, path] = process.argv.slice(2);
  if (command === "keygen" && path) {
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    writeFileSync(path, pair.privateKey.export({ format: "pem", type: "pkcs8" }), { flag: "wx", mode: 0o600 });
    console.log(publicKey(pair.publicKey));
    return;
  }
  const env = process.env;
  const pub = resolveEnvValue(env, "RETE_UPDATE_PUBLIC_KEY");
  const pem = resolveEnvValue(env, "RETE_UPDATE_PRIVATE_KEY");
  const repo = resolveEnvValue(env, "RETE_UPDATE_REPO");
  const whiteLabelConfig = resolveEnvValue(env, "RETE_WHITE_LABEL_CONFIG");
  const VERSION = env.VERSION;
  const baseProfile = resolveBaseProfileFromEnv(env);
  if (command === "check") {
    // Validate the checked-in base template renders with the selected profile
    // (profile placeholder, version and target).
    renderBaseAssetName("0.0.0", "check", baseProfile);
    if (!pub) {
      console.warn("::warning::No update signing key configured: direct GitHub updates only");
    } else if (publicKey(createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" })) !== pub) {
      throw new Error("Invalid RETE_UPDATE_PUBLIC_KEY");
    }
    if (whiteLabelConfig) {
      if (!pub) throw new Error("RETE_WHITE_LABEL_CONFIG requires RETE_UPDATE_PUBLIC_KEY");
      const brand = brandOptions(JSON.parse(readFileSync(whiteLabelConfig, "utf8")), pub);
      renderAssetName(brand.asset_template, {
        brand: brand.brand_id, profile: brand.profile, version: "0.0.0", target: "check",
      });
    }
    return;
  }
  if (command !== "sign" || !path) throw new Error("Usage: sign-update.mjs keygen <private.pem> | check | sign <dist>");
  if (!pub && !pem) {
    // Unsigned forks retain direct GitHub updates only; white-label builds require brand keys.
    if (whiteLabelConfig) throw new Error("White-label updates require RETE_UPDATE_PUBLIC_KEY and RETE_UPDATE_PRIVATE_KEY");
    return;
  }
  if (!pub || !pem) throw new Error("Set both RETE_UPDATE_PUBLIC_KEY and RETE_UPDATE_PRIVATE_KEY");
  const key = createPrivateKey(pem);
  if (publicKey(createPublicKey(key)) !== pub) throw new Error("Update signing keys do not match");
  const brand = whiteLabelConfig
    ? brandOptions(JSON.parse(readFileSync(whiteLabelConfig, "utf8")), pub)
    : undefined;
  // White-label desktop release jobs set this flag (P3 desktop-first scope) so
  // the brand manifest covers the desktop installers that were built; base
  // manifests and full white-label signing keep the complete platform list.
  const desktopOnly = brand && Boolean(resolveEnvValue(env, "RETE_WHITE_LABEL_DESKTOP_ONLY"));
  const document = manifestDocument(
    repo, VERSION, key,
    (name) => readFileSync(join(path, name)),
    brand, brand ? brand.profile : baseProfile,
    desktopOnly ? DESKTOP_PLATFORMS : platforms,
  );
  writeManifest(path, document);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
