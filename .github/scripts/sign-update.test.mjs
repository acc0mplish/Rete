import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  baseBuildIdentity, brandOptions, keyIdFromPublicKey, legacyBaseAssetTemplate,
  legacyProfileAssetTemplate, LEGACY_MANIFEST_FORMAT, LEGACY_MANIFEST_NAME, manifest,
  manifestDocuments, PRIMARY_MANIFEST_FORMAT, PRIMARY_MANIFEST_NAME,
  renderAssetName, renderBaseAssetName, renderBaseAssetNames, resolveBaseProfile, resolveBaseProfileFromEnv,
  resolveEnvValue,
} from "./sign-update.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const repo = "sqlpxc/airhand";
const asset = () => Buffer.from("abc");

test("the shared legacy desktop/Android fixture still verifies with its test public key", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  const key = createPublicKey({ key: Buffer.from(fixture.key, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(fixture.payload), key, Buffer.from(fixture.signature, "base64")));
  const signed = JSON.parse(fixture.payload);
  assert.equal(signed.format, "airhand-update-v1");
  assert.equal(signed.profile, undefined);
  assert.deepEqual(
    Object.keys(signed.assets).sort(),
    [
      "Airhand_1.2.3_android.apk", "Airhand_1.2.3_linux-arm64.deb",
      "Airhand_1.2.3_linux-x64.deb", "Airhand_1.2.3_macos-arm64.dmg",
      "Airhand_1.2.3_macos-x64.dmg", "Airhand_1.2.3_windows-x64-setup.exe",
    ],
  );
  // The publisher still emits those legacy aliases in the compatibility
  // manifest and carries their bytes in the primary Rete manifest too.
  const documents = manifestDocuments(repo, "1.2.3", privateKey, asset);
  assert.equal(documents.primary.filename, PRIMARY_MANIFEST_NAME);
  assert.equal(documents.legacy.filename, LEGACY_MANIFEST_NAME);
  const legacy = JSON.parse(documents.legacy.payload);
  const primary = JSON.parse(documents.primary.payload);
  assert.equal(legacy.format, "airhand-update-v1");
  assert.equal(primary.format, "rete-update-v1");
  assert.equal(legacy.profile, undefined);
  assert.equal(primary.profile, undefined);
  assert.equal(legacy.brand_id, undefined);
  for (const name of Object.keys(signed.assets)) {
    assert.deepEqual(legacy.assets[name], signed.assets[name], name);
    assert.deepEqual(primary.assets[name], signed.assets[name], name);
  }
});

test("base update asset names include the compiled profile from the checked-in build identity", () => {
  assert.equal(baseBuildIdentity.update_asset_name, "Rete_{version}_{profile}_{target}");
  assert.equal(renderBaseAssetName("1.2.3", "android.apk"), "Rete_1.2.3_full_android.apk");
  assert.equal(
    renderBaseAssetName("1.2.3-rc.4", "macos-arm64.dmg", "controller"),
    "Rete_1.2.3-rc.4_controller_macos-arm64.dmg",
  );
  assert.equal(
    renderBaseAssetName("1.2.3", "android.apk", "agent"),
    "Rete_1.2.3_agent_android.apk",
  );
  assert.deepEqual(renderBaseAssetNames("1.2.3", "macos-arm64.dmg", "full"), [
    "Rete_1.2.3_full_macos-arm64.dmg",
    "Airhand_1.2.3_full_macos-arm64.dmg",
    "Airhand_1.2.3_macos-arm64.dmg",
  ]);
  assert.deepEqual(renderBaseAssetNames("1.2.3", "macos-arm64.dmg", "controller"), [
    "Rete_1.2.3_controller_macos-arm64.dmg",
    "Airhand_1.2.3_controller_macos-arm64.dmg",
  ]);
  assert.equal(legacyProfileAssetTemplate(), "Airhand_{version}_{profile}_{target}");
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
  assert.equal(fullKeys.length, 18);
  assert.equal(controllerKeys.length, 12);
  assert.equal(agentKeys.length, 12);
  assert.equal(new Set([...fullKeys, ...controllerKeys, ...agentKeys]).size, 42);
  for (const key of controllerKeys) assert.ok(key.includes("_controller_"), key);
  for (const key of agentKeys) assert.ok(key.includes("_agent_"), key);
  for (const key of fullKeys) {
    assert.ok(key.includes("_full_") || /^Airhand_1\.2\.3_[A-Za-z0-9.-]+$/.test(key), key);
  }
  // Legacy aliases stay attached to the canonical Rete full asset bytes.
  assert.equal(full.assets["Airhand_1.2.3_android.apk"].sha256, full.assets["Rete_1.2.3_full_android.apk"].sha256);
  assert.equal(full.assets["Airhand_1.2.3_full_android.apk"].sha256, full.assets["Rete_1.2.3_full_android.apk"].sha256);
  assert.equal(controller.assets["Airhand_1.2.3_android.apk"], undefined);
  assert.equal(controller.assets["Airhand_1.2.3_controller_android.apk"].sha256, controller.assets["Rete_1.2.3_controller_android.apk"].sha256);
  assert.throws(() => manifest(repo, "1.2.3", privateKey, (name) => (
    name === "Airhand_1.2.3_android.apk" ? Buffer.from("abcd") : asset()
  )));
  assert.throws(() => manifest(repo, "1.2.3", privateKey, (name) => (
    name === "Airhand_1.2.3_full_android.apk" ? Buffer.from("abcd") : asset()
  )));
});

test("release metadata and every installer are covered by the signature", () => {
  const { payload, signature } = manifest(repo, "1.2.3-rc.4", privateKey, asset);
  const signed = JSON.parse(payload);
  assert.equal(signed.format, "rete-update-v1");
  assert.equal(signed.prerelease, true);
  assert.equal(signed.assets["Rete_1.2.3-rc.4_full_android.apk"].size, 3);
  assert.equal(signed.assets["Airhand_1.2.3-rc.4_full_android.apk"].size, 3);
  assert.equal(signed.assets["Airhand_1.2.3-rc.4_android.apk"].size, 3);
  assert.equal(Object.keys(signed.assets).length, 18);
  const valid = (value) => verify("sha256", Buffer.from(value), publicKey, Buffer.from(signature, "base64"));
  assert.ok(valid(payload));
  assert.ok(!valid(payload.replace("true", "false")));
  assert.ok(!valid(payload.replace("ba78", "ffff")));
  assert.throws(() => manifest(repo, "1.2.3", privateKey, () => Buffer.alloc(0)));
});

test("release CLI: unsigned builds, mismatched keys and signing with a new key", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rete-sign-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const env = { ...process.env, RETE_UPDATE_REPO: repo, VERSION: "1.2.3",
    RETE_PROFILE: "", RETE_BUILD_PROFILE: "",
    RETE_UPDATE_PUBLIC_KEY: "", RETE_UPDATE_PRIVATE_KEY: "",
    AIRHAND_UPDATE_REPO: "", AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "",
    AIRHAND_UPDATE_PUBLIC_KEY: "", AIRHAND_UPDATE_PRIVATE_KEY: "" };
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { env, stdio: "pipe", encoding: "utf8" });
  const primaryOutput = join(tmp, PRIMARY_MANIFEST_NAME);
  const legacyOutput = join(tmp, LEGACY_MANIFEST_NAME);
  run("sign", tmp);
  assert.ok(!existsSync(primaryOutput));
  assert.ok(!existsSync(legacyOutput));
  const pem = join(tmp, "private.pem");
  env.RETE_UPDATE_PUBLIC_KEY = run("keygen", pem).trim();
  assert.throws(() => run("keygen", pem)); // Never silently replace the previous key.
  run("check");
  for (const name of Object.keys(JSON.parse(manifest(repo, env.VERSION, privateKey, asset).payload).assets)) {
    writeFileSync(join(tmp, name), asset());
  }
  assert.throws(() => run("sign", tmp));
  env.RETE_UPDATE_PRIVATE_KEY = privateKey.export({ type: "pkcs8", format: "pem" });
  assert.throws(() => run("sign", tmp));
  env.RETE_UPDATE_PRIVATE_KEY = readFileSync(pem, "utf8");
  run("sign", tmp);
  const key = createPublicKey({ key: Buffer.from(env.RETE_UPDATE_PUBLIC_KEY, "base64"), format: "der", type: "spki" });
  for (const [file, format] of [[primaryOutput, "rete-update-v1"], [legacyOutput, "airhand-update-v1"]]) {
    const { payload, signature } = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(JSON.parse(payload).format, format);
    assert.ok(verify("sha256", Buffer.from(payload), key, Buffer.from(signature, "base64")));
  }
});

test("release profile env resolution accepts RETE names first and legacy fallback", () => {
  assert.equal(resolveBaseProfileFromEnv({ RETE_PROFILE: "controller" }), "controller");
  assert.equal(resolveBaseProfileFromEnv({ RETE_BUILD_PROFILE: "agent" }), "agent");
  assert.equal(
    resolveBaseProfileFromEnv({ RETE_PROFILE: "controller", AIRHAND_PROFILE: "agent" }),
    "controller",
  );
  assert.equal(
    resolveBaseProfileFromEnv({ RETE_PROFILE: "", RETE_BUILD_PROFILE: "   ", AIRHAND_PROFILE: "agent" }),
    "agent",
  );
  assert.equal(
    resolveBaseProfileFromEnv({ RETE_PROFILE: "", RETE_BUILD_PROFILE: "", AIRHAND_BUILD_PROFILE: "controller" }),
    "controller",
  );
  assert.throws(() => resolveBaseProfileFromEnv({ RETE_PROFILE: "relay" }), /Invalid base build profile: relay/);
  assert.throws(
    () => resolveBaseProfileFromEnv({ RETE_PROFILE: "controller", RETE_BUILD_PROFILE: "agent" }),
    /RETE_PROFILE=controller conflicts with RETE_BUILD_PROFILE=agent/,
  );
  assert.throws(
    () => resolveBaseProfileFromEnv({ RETE_PROFILE: "controller", AIRHAND_BUILD_PROFILE: "agent" }),
    /RETE_PROFILE=controller conflicts with AIRHAND_BUILD_PROFILE=agent/,
  );
});

test("build setting env aliases prefer RETE names, ignore blanks, and fall back to AIRHAND", () => {
  assert.equal(resolveEnvValue({}, "RETE_X", "AIRHAND_X"), undefined);
  assert.equal(resolveEnvValue({ AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "legacy");
  assert.equal(resolveEnvValue({ RETE_X: "new", AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "new");
  assert.equal(resolveEnvValue({ RETE_X: "", AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "legacy");
  assert.equal(resolveEnvValue({ RETE_X: "   ", AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "legacy");
  assert.equal(resolveEnvValue({ RETE_X: "new" }, "RETE_X", "AIRHAND_X"), "new");
});

test("release workflow uses the same profile-qualified names and full legacy aliases", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s*RETE_PROFILE: full$/m);
  assert.match(workflow, /^\s*RETE_BUILD_PROFILE: full$/m);
  assert.match(workflow, /^\s*AIRHAND_PROFILE: full$/m);
  assert.match(workflow, /^\s*AIRHAND_BUILD_PROFILE: full$/m);
  const targets = [
    "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
    "linux-x64.deb", "linux-arm64.deb", "android.apk", "ios-unsigned.ipa",
  ];
  assert.equal((workflow.match(/\(link "Rete_\$\{v\}_\$\{RETE_PROFILE\}_[^"]+"\)/g) ?? []).length, targets.length);
  for (const target of targets) {
    assert.ok(workflow.includes(`$(link "Rete_\${v}_\${RETE_PROFILE}_${target}")`), target);
  }
  const aliasMatch = workflow.match(/for target in ([\s\S]*?); do/);
  assert.ok(aliasMatch, "legacy alias loop not found");
  const aliasTargets = aliasMatch[1].replace(/\\\s*\n/g, " ").trim().split(/\s+/);
  assert.deepEqual(aliasTargets, targets);
  assert.ok(workflow.includes('cp "Rete_${VERSION}_${RETE_PROFILE}_${target}" "Airhand_${VERSION}_${RETE_PROFILE}_${target}"'));
  assert.ok(workflow.includes('cp "Rete_${VERSION}_${RETE_PROFILE}_${target}" "Airhand_${VERSION}_${target}"'));
  for (const fragment of [
    "Rete_\${VERSION}_\${RETE_PROFILE}_windows-x64-setup.exe",
    "Rete_\${VERSION}_\${RETE_PROFILE}_linux-${{ matrix.arch }}.deb",
    "Rete_\${VERSION}_\${RETE_PROFILE}_macos-${{ matrix.arch }}.dmg",
    "Rete_\${VERSION}_\${RETE_PROFILE}_android.apk",
    "Rete_\${VERSION}_\${RETE_PROFILE}_ios-unsigned.ipa",
  ]) {
    assert.ok(workflow.includes(fragment), fragment);
  }
  // The base manifest keys and the legacy alias filenames use identical rules.
  const names = renderBaseAssetNames("1.2.3", "android.apk", "full");
  assert.deepEqual(names, [
    "Rete_1.2.3_full_android.apk",
    "Airhand_1.2.3_full_android.apk",
    "Airhand_1.2.3_android.apk",
  ]);
});

test("release workflow accepts RETE aliases first with legacy secret and variable fallback", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  for (const [primary, legacy] of [
    ["vars.RETE_SERVER", "vars.AIRHAND_SERVER"],
    ["vars.RETE_SERVER_FP", "vars.AIRHAND_SERVER_FP"],
    ["vars.RETE_UPDATE_PUBLIC_KEY", "vars.AIRHAND_UPDATE_PUBLIC_KEY"],
  ]) {
    assert.ok(workflow.includes(`${primary} || ${legacy}`), `${primary} || ${legacy}`);
  }
  assert.ok(workflow.includes("vars.RETE_UPDATE_REPO || vars.AIRHAND_UPDATE_REPO || github.repository"));
  assert.ok(workflow.includes("secrets.RETE_UPDATE_PRIVATE_KEY || secrets.AIRHAND_UPDATE_PRIVATE_KEY"));
  for (const [primary, legacy] of [
    ["secrets.RETE_ANDROID_KEYSTORE_BASE64", "secrets.ANDROID_KEYSTORE_BASE64"],
    ["secrets.RETE_ANDROID_KEYSTORE_PASSWORD", "secrets.ANDROID_KEYSTORE_PASSWORD"],
    ["secrets.RETE_ANDROID_KEY_ALIAS", "secrets.ANDROID_KEY_ALIAS"],
    ["secrets.RETE_ANDROID_KEY_PASSWORD", "secrets.ANDROID_KEY_PASSWORD"],
  ]) {
    assert.ok(workflow.includes(`${primary} || ${legacy}`), `${primary} || ${legacy}`);
  }
  assert.match(workflow, /^\s*RETE_KEYSTORE_PASSWORD: /m);
  assert.match(workflow, /^\s*AIRHAND_KEYSTORE_PASSWORD: /m);
  assert.match(workflow, /^\s*RETE_UPDATE_PRIVATE_KEY: /m);
  assert.match(workflow, /^\s*AIRHAND_UPDATE_PRIVATE_KEY: /m);
});

test("release CLI: RETE update env names win, blank names fall back, conflicts keep legacy", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rete-sign-alias-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const pemPath = join(tmp, "new.pem");
  const baseEnv = { ...process.env, VERSION: "1.2.3",
    RETE_PROFILE: "", RETE_BUILD_PROFILE: "", AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "",
    RETE_UPDATE_REPO: "", AIRHAND_UPDATE_REPO: "",
    RETE_UPDATE_PUBLIC_KEY: "", RETE_UPDATE_PRIVATE_KEY: "",
    AIRHAND_UPDATE_PUBLIC_KEY: "", AIRHAND_UPDATE_PRIVATE_KEY: "",
    RETE_WHITE_LABEL_CONFIG: "", AIRHAND_WHITE_LABEL_CONFIG: "" };
  const run = (env, ...args) => execFileSync(process.execPath, [script, ...args], {
    env, stdio: "pipe", encoding: "utf8",
  });
  const newPub = run(baseEnv, "keygen", pemPath).trim();
  const newPem = readFileSync(pemPath, "utf8");
  const legacyPub = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const legacyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const names = Object.keys(JSON.parse(manifest("rete/repo", "1.2.3", privateKey, asset).payload).assets);
  for (const name of names) writeFileSync(join(tmp, name), asset());

  // New names win over legacy names when both are set.
  const primaryEnv = {
    ...baseEnv,
    RETE_UPDATE_REPO: "rete/repo",
    AIRHAND_UPDATE_REPO: "legacy/repo",
    RETE_UPDATE_PUBLIC_KEY: newPub,
    AIRHAND_UPDATE_PUBLIC_KEY: legacyPub,
    RETE_UPDATE_PRIVATE_KEY: newPem,
    AIRHAND_UPDATE_PRIVATE_KEY: legacyPem,
  };
  run(primaryEnv, "check");
  run(primaryEnv, "sign", tmp);
  const signed = JSON.parse(readFileSync(join(tmp, PRIMARY_MANIFEST_NAME), "utf8"));
  const payload = JSON.parse(signed.payload);
  assert.equal(payload.format, "rete-update-v1");
  assert.equal(payload.repo, "rete/repo");
  const newKey = createPublicKey({ key: Buffer.from(newPub, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(signed.payload), newKey, Buffer.from(signed.signature, "base64")));
  assert.ok(!verify("sha256", Buffer.from(signed.payload), publicKey, Buffer.from(signed.signature, "base64")));
  const legacySigned = JSON.parse(readFileSync(join(tmp, LEGACY_MANIFEST_NAME), "utf8"));
  assert.equal(JSON.parse(legacySigned.payload).format, "airhand-update-v1");
  assert.equal(JSON.parse(legacySigned.payload).repo, "rete/repo");
  rmSync(join(tmp, PRIMARY_MANIFEST_NAME));
  rmSync(join(tmp, LEGACY_MANIFEST_NAME));

  // Blank RETE names are ignored and the legacy names are used.
  const fallbackEnv = {
    ...baseEnv,
    RETE_UPDATE_REPO: "  ",
    AIRHAND_UPDATE_REPO: repo,
    RETE_UPDATE_PUBLIC_KEY: "",
    AIRHAND_UPDATE_PUBLIC_KEY: legacyPub,
    RETE_UPDATE_PRIVATE_KEY: " ",
    AIRHAND_UPDATE_PRIVATE_KEY: legacyPem,
  };
  run(fallbackEnv, "check");
  run(fallbackEnv, "sign", tmp);
  const fallback = JSON.parse(readFileSync(join(tmp, PRIMARY_MANIFEST_NAME), "utf8"));
  const fallbackPayload = JSON.parse(fallback.payload);
  assert.equal(fallbackPayload.repo, repo);
  assert.equal(fallbackPayload.format, "rete-update-v1");
  assert.ok(verify("sha256", Buffer.from(fallback.payload), publicKey, Buffer.from(fallback.signature, "base64")));
  const fallbackLegacy = JSON.parse(readFileSync(join(tmp, LEGACY_MANIFEST_NAME), "utf8"));
  assert.equal(JSON.parse(fallbackLegacy.payload).format, "airhand-update-v1");
  rmSync(join(tmp, PRIMARY_MANIFEST_NAME));
  rmSync(join(tmp, LEGACY_MANIFEST_NAME));

  // An invalid new public key wins over a valid legacy key (new name is primary).
  assert.throws(() => run({ ...fallbackEnv, RETE_UPDATE_PUBLIC_KEY: "not-a-key" }, "check"));
  // New white-label config name wins over a missing legacy path.
  const configPath = join(tmp, "white-label.json");
  writeFileSync(configPath, JSON.stringify({
    schema_version: 1, brand_id: "acme", profile: "full",
    update_channel: "stable-acme-full",
    update_asset_name: "Acme_{version}_{profile}_{brand}_{target}",
    update_signing_key_id: keyIdFromPublicKey(newPub),
  }));
  run({ ...primaryEnv, RETE_WHITE_LABEL_CONFIG: configPath, AIRHAND_WHITE_LABEL_CONFIG: join(tmp, "missing.json") }, "check");
});

test("the brand update key id matches the client's P-256 raw-point rule", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  assert.equal(keyIdFromPublicKey(fixture.key), "739634a4b02963ce80428bb5c9f186ef");
});

test("white-label manifest binds brand/profile/channel/key id and rendered assets", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rete-sign-brand-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const baseEnv = { ...process.env, RETE_UPDATE_REPO: repo, VERSION: "1.2.3",
    RETE_PROFILE: "", RETE_BUILD_PROFILE: "", AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "" };
  for (const name of [
    "RETE_WHITE_LABEL_CONFIG", "AIRHAND_WHITE_LABEL_CONFIG",
    "RETE_UPDATE_PUBLIC_KEY", "AIRHAND_UPDATE_PUBLIC_KEY",
    "RETE_UPDATE_PRIVATE_KEY", "AIRHAND_UPDATE_PRIVATE_KEY",
    "RETE_UPDATE_REPO", "AIRHAND_UPDATE_REPO",
  ]) {
    delete baseEnv[name];
  }
  baseEnv.RETE_UPDATE_REPO = repo;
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
    ...baseEnv, RETE_UPDATE_PUBLIC_KEY: pub, RETE_UPDATE_PRIVATE_KEY: readFileSync(pem, "utf8"),
    RETE_WHITE_LABEL_CONFIG: configPath,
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
  const key = createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
  for (const [manifestName, format] of [
    [PRIMARY_MANIFEST_NAME, "rete-update-v1"],
    [LEGACY_MANIFEST_NAME, "airhand-update-v1"],
  ]) {
    const signed = JSON.parse(readFileSync(join(tmp, manifestName), "utf8"));
    const payload = JSON.parse(signed.payload);
    assert.equal(payload.format, format);
    assert.equal(payload.brand_id, "acme");
    assert.equal(payload.profile, "full");
    assert.equal(payload.channel, "stable-acme-full");
    assert.equal(payload.signing_key_id, config.update_signing_key_id);
    assert.deepEqual(Object.keys(payload.assets), names);
    assert.ok(verify("sha256", Buffer.from(signed.payload), key, Buffer.from(signed.signature, "base64")));
  }
  // Wrong brand key id is rejected before signing.
  const mismatch = { ...config, update_signing_key_id: "0".repeat(32) };
  writeFileSync(configPath, JSON.stringify(mismatch));
  assert.throws(() => run("check"));
  assert.throws(() => brandOptions(mismatch, pub));
});
