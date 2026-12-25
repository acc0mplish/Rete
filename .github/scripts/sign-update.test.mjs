import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { brandOptions, keyIdFromPublicKey, manifest, renderAssetName, renderBaseAssetName } from "./sign-update.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const repo = "sqlpxc/airhand";
const asset = () => Buffer.from("abc");

test("the shared desktop/Android fixture matches the publisher and verifies with its test public key", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  const key = createPublicKey({ key: Buffer.from(fixture.key, "base64"), format: "der", type: "spki" });
  assert.equal(manifest(repo, "1.2.3", privateKey, asset).payload, fixture.payload);
  assert.ok(verify("sha256", Buffer.from(fixture.payload), key, Buffer.from(fixture.signature, "base64")));
});

test("base update asset names come from the checked-in build identity", () => {
  assert.equal(renderBaseAssetName("1.2.3", "android.apk"), "Airhand_1.2.3_android.apk");
  assert.equal(renderBaseAssetName("1.2.3-rc.4", "macos-arm64.dmg"), "Airhand_1.2.3-rc.4_macos-arm64.dmg");
});

test("release metadata and every installer are covered by the signature", () => {
  const { payload, signature } = manifest(repo, "1.2.3-rc.4", privateKey, asset);
  const signed = JSON.parse(payload);
  assert.equal(signed.prerelease, true);
  assert.equal(signed.assets["Airhand_1.2.3-rc.4_android.apk"].size, 3);
  const valid = (value) => verify("sha256", Buffer.from(value), publicKey, Buffer.from(signature, "base64"));
  assert.ok(valid(payload));
  assert.ok(!valid(payload.replace("true", "false")));
  assert.ok(!valid(payload.replace("ba78", "ffff")));
  assert.throws(() => manifest(repo, "1.2.3", privateKey, () => Buffer.alloc(0)));
});

test("release CLI: unsigned builds, mismatched keys and signing with a new key", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "airhand-sign-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const env = { ...process.env, AIRHAND_UPDATE_REPO: repo, VERSION: "1.2.3",
    AIRHAND_UPDATE_PUBLIC_KEY: "", AIRHAND_UPDATE_PRIVATE_KEY: "" };
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { env, stdio: "pipe", encoding: "utf8" });
  const output = join(tmp, "Airhand-update.json");
  run("sign", tmp);
  assert.ok(!existsSync(output));
  const pem = join(tmp, "private.pem");
  env.AIRHAND_UPDATE_PUBLIC_KEY = run("keygen", pem).trim();
  assert.throws(() => run("keygen", pem)); // Never silently replace the previous key.
  run("check");
  for (const name of Object.keys(JSON.parse(manifest(repo, env.VERSION, privateKey, asset).payload).assets)) {
    writeFileSync(join(tmp, name), asset());
  }
  assert.throws(() => run("sign", tmp));
  env.AIRHAND_UPDATE_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => run("sign", tmp));
  env.AIRHAND_UPDATE_PRIVATE_KEY = readFileSync(pem, "utf8");
  run("sign", tmp);
  const { payload, signature } = JSON.parse(readFileSync(output));
  const key = createPublicKey({ key: Buffer.from(env.AIRHAND_UPDATE_PUBLIC_KEY, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(payload), key, Buffer.from(signature, "base64")));
});

test("the brand update key id matches the client's P-256 raw-point rule", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  assert.equal(keyIdFromPublicKey(fixture.key), "739634a4b02963ce80428bb5c9f186ef");
});

test("white-label manifest binds brand/profile/channel/key id and rendered assets", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "airhand-sign-brand-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const baseEnv = { ...process.env, AIRHAND_UPDATE_REPO: repo, VERSION: "1.2.3" };
  delete baseEnv.AIRHAND_WHITE_LABEL_CONFIG;
  delete baseEnv.AIRHAND_UPDATE_PUBLIC_KEY;
  delete baseEnv.AIRHAND_UPDATE_PRIVATE_KEY;
  const pem = join(tmp, "private.pem");
  const pub = execFileSync(process.execPath, [script, "keygen", pem], { env: baseEnv, encoding: "utf8" }).trim();
  const configPath = join(tmp, "white-label.json");
  const config = {
    schema_version: 1, brand_id: "acme", profile: "full",
    update_channel: "stable-acme-full",
    update_asset_name: "Acme_Remote_{version}_{profile}_{brand}_{target}",
    update_signing_key_id: keyIdFromPublicKey(pub),
  };
  writeFileSync(configPath, JSON.stringify(config));
  const env = {
    ...baseEnv, AIRHAND_UPDATE_PUBLIC_KEY: pub, AIRHAND_UPDATE_PRIVATE_KEY: readFileSync(pem, "utf8"),
    AIRHAND_WHITE_LABEL_CONFIG: configPath,
  };
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { env, stdio: "pipe", encoding: "utf8" });
  run("check");
  const targets = [
    "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
    "linux-x64.deb", "linux-arm64.deb", "android.apk",
  ];
  const names = targets.map((target) => renderAssetName(config.update_asset_name, {
    brand: config.brand_id, profile: config.profile, version: "1.2.3", target,
  }));
  for (const name of names) writeFileSync(join(tmp, name), asset());
  run("sign", tmp);
  const signed = JSON.parse(readFileSync(join(tmp, "Airhand-update.json"), "utf8"));
  const payload = JSON.parse(signed.payload);
  assert.equal(payload.format, "airhand-update-v1");
  assert.equal(payload.brand_id, "acme");
  assert.equal(payload.profile, "full");
  assert.equal(payload.channel, "stable-acme-full");
  assert.equal(payload.signing_key_id, config.update_signing_key_id);
  assert.deepEqual(Object.keys(payload.assets), names);
  const key = createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(signed.payload), key, Buffer.from(signed.signature, "base64")));
  // Wrong brand key id is rejected before signing.
  const mismatch = { ...config, update_signing_key_id: "0".repeat(32) };
  writeFileSync(configPath, JSON.stringify(mismatch));
  assert.throws(() => run("check"));
  assert.throws(() => brandOptions(mismatch, pub));
});
