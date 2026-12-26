import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  baseBuildIdentity, brandOptions, keyIdFromPublicKey, legacyBaseAssetTemplate, manifest,
  renderAssetName, renderBaseAssetName, renderBaseAssetNames, resolveBaseProfile, resolveBaseProfileFromEnv,
} from "./sign-update.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const repo = "sqlpxc/airhand";
const asset = () => Buffer.from("abc");

test("the shared legacy desktop/Android fixture still verifies with its test public key", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  const key = createPublicKey({ key: Buffer.from(fixture.key, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(fixture.payload), key, Buffer.from(fixture.signature, "base64")));
  const signed = JSON.parse(fixture.payload);
  assert.equal(signed.profile, undefined);
  assert.deepEqual(
    Object.keys(signed.assets).sort(),
    [
      "Airhand_1.2.3_android.apk", "Airhand_1.2.3_linux-arm64.deb",
      "Airhand_1.2.3_linux-x64.deb", "Airhand_1.2.3_macos-arm64.dmg",
      "Airhand_1.2.3_macos-x64.dmg", "Airhand_1.2.3_windows-x64-setup.exe",
    ],
  );
  // The publisher still emits those legacy aliases for full-profile releases.
  const published = JSON.parse(manifest(repo, "1.2.3", privateKey, asset).payload);
  for (const name of Object.keys(signed.assets)) {
    assert.deepEqual(published.assets[name], signed.assets[name], name);
  }
});

test("base update asset names include the compiled profile from the checked-in build identity", () => {
  assert.equal(baseBuildIdentity.update_asset_name, "Airhand_{version}_{profile}_{target}");
  assert.equal(renderBaseAssetName("1.2.3", "android.apk"), "Airhand_1.2.3_full_android.apk");
  assert.equal(
    renderBaseAssetName("1.2.3-rc.4", "macos-arm64.dmg", "controller"),
    "Airhand_1.2.3-rc.4_controller_macos-arm64.dmg",
  );
  assert.equal(
    renderBaseAssetName("1.2.3", "android.apk", "agent"),
    "Airhand_1.2.3_agent_android.apk",
  );
  assert.deepEqual(renderBaseAssetNames("1.2.3", "macos-arm64.dmg", "full"), [
    "Airhand_1.2.3_full_macos-arm64.dmg",
    "Airhand_1.2.3_macos-arm64.dmg",
  ]);
  assert.deepEqual(renderBaseAssetNames("1.2.3", "macos-arm64.dmg", "controller"), [
    "Airhand_1.2.3_controller_macos-arm64.dmg",
  ]);
  assert.equal(legacyBaseAssetTemplate(), "Airhand_{version}_{target}");
  assert.equal(resolveBaseProfile(undefined), "full");
  assert.equal(resolveBaseProfile(""), "full");
  assert.equal(resolveBaseProfile("agent"), "agent");
  assert.throws(() => resolveBaseProfile("relay"));
  assert.throws(() => renderBaseAssetName("1.2.3", "android.apk", "relay"));
});

test("release profile env resolution validates allowlist and conflicts", () => {
  assert.equal(resolveBaseProfileFromEnv({}), "full");
  assert.equal(resolveBaseProfileFromEnv({ AIRHAND_PROFILE: "controller" }), "controller");
  assert.equal(resolveBaseProfileFromEnv({ AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "agent" }), "agent");
  assert.equal(
    resolveBaseProfileFromEnv({ AIRHAND_PROFILE: " agent ", AIRHAND_BUILD_PROFILE: "agent" }),
    "agent",
  );
  assert.throws(() => resolveBaseProfileFromEnv({ AIRHAND_PROFILE: "relay" }), /Invalid base build profile: relay/);
  assert.throws(
    () => resolveBaseProfileFromEnv({ AIRHAND_PROFILE: "controller", AIRHAND_BUILD_PROFILE: "agent" }),
    /AIRHAND_PROFILE=controller conflicts with AIRHAND_BUILD_PROFILE=agent/,
  );
});

test("profile-qualified asset names do not collide across profiles and legacy alias is full-only", () => {
  const full = JSON.parse(manifest(repo, "1.2.3", privateKey, asset, undefined, "full").payload);
  const controller = JSON.parse(manifest(repo, "1.2.3", privateKey, asset, undefined, "controller").payload);
  const agent = JSON.parse(manifest(repo, "1.2.3", privateKey, asset, undefined, "agent").payload);
  const fullKeys = Object.keys(full.assets);
  const controllerKeys = Object.keys(controller.assets);
  const agentKeys = Object.keys(agent.assets);
  assert.equal(fullKeys.length, 12);
  assert.equal(controllerKeys.length, 6);
  assert.equal(agentKeys.length, 6);
  assert.equal(new Set([...fullKeys, ...controllerKeys, ...agentKeys]).size, 24);
  for (const key of controllerKeys) assert.ok(key.includes("_controller_"), key);
  for (const key of agentKeys) assert.ok(key.includes("_agent_"), key);
  for (const key of fullKeys) {
    assert.ok(key.includes("_full_") || !key.includes("_controller_") && !key.includes("_agent_"), key);
  }
  // Legacy aliases stay attached to the profile-qualified full asset bytes.
  assert.equal(full.assets["Airhand_1.2.3_android.apk"].sha256, full.assets["Airhand_1.2.3_full_android.apk"].sha256);
  assert.equal(controller.assets["Airhand_1.2.3_android.apk"], undefined);
  assert.throws(() => manifest(repo, "1.2.3", privateKey, (name) => (
    name.startsWith("Airhand_1.2.3_") && !name.includes("_full_") ? Buffer.from("abcd") : asset()
  )));
});

test("release metadata and every installer are covered by the signature", () => {
  const { payload, signature } = manifest(repo, "1.2.3-rc.4", privateKey, asset);
  const signed = JSON.parse(payload);
  assert.equal(signed.prerelease, true);
  assert.equal(signed.assets["Airhand_1.2.3-rc.4_android.apk"].size, 3);
  assert.equal(signed.assets["Airhand_1.2.3-rc.4_full_android.apk"].size, 3);
  assert.equal(Object.keys(signed.assets).length, 12);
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
    AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "",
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

test("release workflow uses the same profile-qualified names and full legacy aliases", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s*AIRHAND_PROFILE: full$/m);
  assert.match(workflow, /^\s*AIRHAND_BUILD_PROFILE: full$/m);
  const targets = [
    "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
    "linux-x64.deb", "linux-arm64.deb", "android.apk", "ios-unsigned.ipa",
  ];
  assert.equal((workflow.match(/\(link "Airhand_\$\{v\}_\$\{AIRHAND_PROFILE\}_[^"]+"\)/g) ?? []).length, targets.length);
  for (const target of targets) {
    assert.ok(workflow.includes(`$(link "Airhand_\${v}_\${AIRHAND_PROFILE}_${target}")`), target);
  }
  const aliasMatch = workflow.match(/for target in ([\s\S]*?); do/);
  assert.ok(aliasMatch, "legacy alias loop not found");
  const aliasTargets = aliasMatch[1].replace(/\\\s*\n/g, " ").trim().split(/\s+/);
  assert.deepEqual(aliasTargets, targets);
  assert.ok(workflow.includes('cp "Airhand_${VERSION}_${AIRHAND_PROFILE}_${target}" "Airhand_${VERSION}_${target}"'));
  // The base manifest keys and the legacy alias filenames use identical rules.
  const names = renderBaseAssetNames("1.2.3", "android.apk", "full");
  assert.deepEqual(names, ["Airhand_1.2.3_full_android.apk", "Airhand_1.2.3_android.apk"]);
});

test("the brand update key id matches the client's P-256 raw-point rule", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  assert.equal(keyIdFromPublicKey(fixture.key), "739634a4b02963ce80428bb5c9f186ef");
});

test("white-label manifest binds brand/profile/channel/key id and rendered assets", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "airhand-sign-brand-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const baseEnv = { ...process.env, AIRHAND_UPDATE_REPO: repo, VERSION: "1.2.3",
    AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "" };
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
