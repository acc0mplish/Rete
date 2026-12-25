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

export function renderBaseAssetName(version, target) {
  return renderTemplate(baseBuildIdentity.update_asset_name, {
    "{version}": version, "{target}": target,
  });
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
    throw new Error("White-label update_signing_key_id does not match AIRHAND_UPDATE_PUBLIC_KEY");
  }
  return {
    brand_id: config.brand_id,
    profile: config.profile,
    channel: config.update_channel,
    asset_template: config.update_asset_name,
    signing_key_id: signingKeyId,
  };
}

export function manifest(repo, version, privateKey, readAsset, brand = undefined) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version)) {
    throw new Error("Invalid update repository or version");
  }
  const assets = {};
  for (const platform of platforms) {
    const name = brand
      ? renderAssetName(brand.asset_template, {
        brand: brand.brand_id, profile: brand.profile, version, target: platform,
      })
      : renderBaseAssetName(version, platform);
    const file = readAsset(name);
    if (!file.length || file.length > 512 * 1024 * 1024) throw new Error(`Invalid size: ${name}`);
    assets[name] = { size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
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
  const { AIRHAND_UPDATE_PUBLIC_KEY: pub, AIRHAND_UPDATE_PRIVATE_KEY: pem, AIRHAND_UPDATE_REPO: repo, VERSION, AIRHAND_WHITE_LABEL_CONFIG: whiteLabelConfig } = process.env;
  if (command === "check") {
    if (!pub) {
      console.warn("::warning::No update signing key configured: direct GitHub updates only");
    } else if (publicKey(createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" })) !== pub) {
      throw new Error("Invalid AIRHAND_UPDATE_PUBLIC_KEY");
    }
    if (whiteLabelConfig) {
      if (!pub) throw new Error("AIRHAND_WHITE_LABEL_CONFIG requires AIRHAND_UPDATE_PUBLIC_KEY");
      brandOptions(JSON.parse(readFileSync(whiteLabelConfig, "utf8")), pub);
    }
    return;
  }
  if (command !== "sign" || !path) throw new Error("Usage: sign-update.mjs keygen <private.pem> | check | sign <dist>");
  if (!pub && !pem) {
    // Unsigned forks retain direct GitHub updates only; white-label builds require brand keys.
    if (whiteLabelConfig) throw new Error("White-label updates require AIRHAND_UPDATE_PUBLIC_KEY and AIRHAND_UPDATE_PRIVATE_KEY");
    return;
  }
  if (!pub || !pem) throw new Error("Set both AIRHAND_UPDATE_PUBLIC_KEY and AIRHAND_UPDATE_PRIVATE_KEY");
  const key = createPrivateKey(pem);
  if (publicKey(createPublicKey(key)) !== pub) throw new Error("Update signing keys do not match");
  const brand = whiteLabelConfig
    ? brandOptions(JSON.parse(readFileSync(whiteLabelConfig, "utf8")), pub)
    : undefined;
  const signed = manifest(repo, VERSION, key, (name) => readFileSync(join(path, name)), brand);
  writeFileSync(join(path, "Airhand-update.json"), JSON.stringify(signed) + "\n", { flag: "wx" });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
