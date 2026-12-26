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

// Base desktop/mobile release profiles. New releases publish the
// profile-qualified asset name; the full profile also publishes legacy aliases.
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

// Build/signing/update setting alias contract (M2 decision A): the new
// RETE_* name wins, a blank new value is ignored, and the legacy AIRHAND_*
// name remains a fallback for one major release.
export function resolveEnvValue(env, primary, legacy) {
  if (!isBlankEnv(env?.[primary])) return String(env[primary]);
  if (!isBlankEnv(env?.[legacy])) return String(env[legacy]);
  return undefined;
}

function resolveProfileEnv(env, primary, legacy) {
  if (!isBlankEnv(env?.[primary])) {
    return { name: primary, value: resolveBaseProfile(env[primary]) };
  }
  if (!isBlankEnv(env?.[legacy])) {
    return { name: legacy, value: resolveBaseProfile(env[legacy]) };
  }
  return null;
}

// Resolves RETE_PROFILE / RETE_BUILD_PROFILE first, then legacy
// AIRHAND_PROFILE / AIRHAND_BUILD_PROFILE, with the same invalid/conflict
// rules as the desktop and mobile build wrappers. Blank values are unset.
export function resolveBaseProfileFromEnv(env = process.env) {
  const primary = resolveProfileEnv(env, "RETE_PROFILE", "AIRHAND_PROFILE");
  const build = resolveProfileEnv(env, "RETE_BUILD_PROFILE", "AIRHAND_BUILD_PROFILE");
  if (primary !== null && build !== null && primary.value !== build.value) {
    throw new Error(`${primary.name}=${primary.value} conflicts with ${build.name}=${build.value}`);
  }
  return primary?.value ?? build?.value ?? "full";
}

// Legacy template derived by removing {profile} and one adjacent `_` or `.`.
// Returns null when no compatible legacy name can be derived.
export function legacyBaseAssetTemplate(template = baseBuildIdentity.update_asset_name) {
  const marker = "{profile}";
  const index = template.indexOf(marker);
  if (index === -1) return null;
  if (index > 0 && (template[index - 1] === "_" || template[index - 1] === ".")) {
    const legacy = template.slice(0, index - 1) + template.slice(index + marker.length);
    return legacy.includes(marker) ? null : legacy;
  }
  const after = index + marker.length;
  if (after < template.length && (template[after] === "_" || template[after] === ".")) {
    const legacy = template.slice(0, index) + template.slice(after + 1);
    return legacy.includes(marker) ? null : legacy;
  }
  return null;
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

export function renderBaseAssetName(version, target, profile = "full") {
  const baseProfile = resolveBaseProfile(profile);
  const placeholders = { "{version}": version, "{target}": target };
  if (baseBuildIdentity.update_asset_name.includes("{profile}")) {
    placeholders["{profile}"] = baseProfile;
  }
  return renderTemplate(baseBuildIdentity.update_asset_name, placeholders);
}

export function renderBaseAssetNames(version, target, profile = "full") {
  const baseProfile = resolveBaseProfile(profile);
  const primary = renderBaseAssetName(version, target, baseProfile);
  const legacyTemplate = legacyBaseAssetTemplate();
  if (baseProfile === "full" && legacyTemplate) {
    const legacy = renderTemplate(legacyTemplate, {
      "{version}": version, "{target}": target,
    });
    if (legacy !== primary) return [primary, legacy];
  }
  return [primary];
}

// White-label build setting fields used to bind a signed manifest to one brand.
export function brandOptions(config, base64Spki) {
  if (!config || config.schema_version !== 1) throw new Error("Unsupported white-label schema");
  for (const field of ["brand_id", "profile", "update_channel", "update_asset_name", "update_signing_key_id"]) {
    if (typeof config[field] !== "string" || !config[field]) {
      throw new Error(`Invalid white-label field: ${field}`);
    }
  }
  const signingKeyId = keyIdFromPublicKey(base64Spki);
  if (config.update_signing_key_id.toLowerCase() !== signingKeyId) {
    throw new Error("White-label update_signing_key_id does not match AIRHAND_UPDATE_PUBLIC_KEY / RETE_UPDATE_PUBLIC_KEY");
  }
  return {
    brand_id: config.brand_id,
    profile: config.profile,
    channel: config.update_channel,
    asset_template: config.update_asset_name,
    signing_key_id: signingKeyId,
  };
}

export function manifest(repo, version, privateKey, readAsset, brand = undefined, baseProfile = "full") {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version)) {
    throw new Error("Invalid update repository or version");
  }
  const assets = {};
  for (const platform of platforms) {
    if (brand) {
      const name = renderAssetName(brand.asset_template, {
        brand: brand.brand_id, profile: brand.profile, version, target: platform,
      });
      const file = readAsset(name);
      if (!file.length || file.length > 512 * 1024 * 1024) throw new Error(`Invalid size: ${name}`);
      assets[name] = { size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
      continue;
    }
    const names = renderBaseAssetNames(version, platform, baseProfile);
    const primary = names[0];
    const file = readAsset(primary);
    if (!file.length || file.length > 512 * 1024 * 1024) throw new Error(`Invalid size: ${primary}`);
    assets[primary] = { size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
    // Legacy `Airhand_<version>_<target>` aliases are published alongside the
    // full profile's profile-qualified asset so installed pre-M2-09 clients keep
    // discovering and verifying the next release.
    for (const alias of names.slice(1)) {
      const aliasFile = readAsset(alias);
      if (!aliasFile.length || aliasFile.length > 512 * 1024 * 1024) {
        throw new Error(`Invalid size: ${alias}`);
      }
      if (!aliasFile.equals(file)) {
        throw new Error(`Legacy update asset alias ${alias} differs from ${primary}`);
      }
      assets[alias] = { size: aliasFile.length, sha256: createHash("sha256").update(aliasFile).digest("hex") };
    }
  }
  const payload = brand
    ? JSON.stringify({
      format: "airhand-update-v1", repo, version, prerelease: version.includes("-"),
      brand_id: brand.brand_id, profile: brand.profile, channel: brand.channel,
      signing_key_id: brand.signing_key_id, assets,
    })
    : JSON.stringify({
      format: "airhand-update-v1", repo, version, prerelease: version.includes("-"), assets,
    });
  const signature = sign("sha256", Buffer.from(payload), privateKey);
  if (!verify("sha256", Buffer.from(payload), createPublicKey(privateKey), signature)) {
    throw new Error("Could not verify the update signature");
  }
  return { payload, signature: signature.toString("base64") };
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
  const pub = resolveEnvValue(env, "RETE_UPDATE_PUBLIC_KEY", "AIRHAND_UPDATE_PUBLIC_KEY");
  const pem = resolveEnvValue(env, "RETE_UPDATE_PRIVATE_KEY", "AIRHAND_UPDATE_PRIVATE_KEY");
  const repo = resolveEnvValue(env, "RETE_UPDATE_REPO", "AIRHAND_UPDATE_REPO");
  const whiteLabelConfig = resolveEnvValue(env, "RETE_WHITE_LABEL_CONFIG", "AIRHAND_WHITE_LABEL_CONFIG");
  const VERSION = env.VERSION;
  const baseProfile = resolveBaseProfileFromEnv(env);
  if (command === "check") {
    // Validate the checked-in base template renders with the selected profile
    // (profile placeholder, version and target) and that the legacy template,
    // if any, is still derivable.
    renderBaseAssetNames("0.0.0", "check", baseProfile);
    if (!pub) {
      console.warn("::warning::No update signing key configured: direct GitHub updates only");
    } else if (publicKey(createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" })) !== pub) {
      throw new Error("Invalid AIRHAND_UPDATE_PUBLIC_KEY (or RETE_UPDATE_PUBLIC_KEY)");
    }
    if (whiteLabelConfig) {
      if (!pub) throw new Error("AIRHAND_WHITE_LABEL_CONFIG requires AIRHAND_UPDATE_PUBLIC_KEY (or RETE_WHITE_LABEL_CONFIG requires RETE_UPDATE_PUBLIC_KEY)");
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
    if (whiteLabelConfig) throw new Error("White-label updates require AIRHAND_UPDATE_PUBLIC_KEY and AIRHAND_UPDATE_PRIVATE_KEY (or RETE_UPDATE_PUBLIC_KEY and RETE_UPDATE_PRIVATE_KEY)");
    return;
  }
  if (!pub || !pem) throw new Error("Set both AIRHAND_UPDATE_PUBLIC_KEY and AIRHAND_UPDATE_PRIVATE_KEY (or RETE_UPDATE_PUBLIC_KEY and RETE_UPDATE_PRIVATE_KEY)");
  const key = createPrivateKey(pem);
  if (publicKey(createPublicKey(key)) !== pub) throw new Error("Update signing keys do not match");
  const brand = whiteLabelConfig
    ? brandOptions(JSON.parse(readFileSync(whiteLabelConfig, "utf8")), pub)
    : undefined;
  const signed = manifest(
    repo, VERSION, key,
    (name) => readFileSync(join(path, name)),
    brand, brand ? brand.profile : baseProfile,
  );
  writeFileSync(join(path, "Airhand-update.json"), JSON.stringify(signed) + "\n", { flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
