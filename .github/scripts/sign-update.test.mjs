import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  BASE_PROFILES, DESKTOP_PLATFORMS, baseBuildIdentity, brandOptions, keyIdFromPublicKey,
  manifest,
  manifestDocument, PRIMARY_MANIFEST_FORMAT, PRIMARY_MANIFEST_NAME,
  renderAssetName, renderBaseAssetName, resolveBaseProfile, resolveBaseProfileFromEnv,
  resolveEnvValue,
} from "./sign-update.mjs";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const repo = "sqlpxc/rete";
const asset = () => Buffer.from("abc");

test("the shared desktop/Android fixture verifies with its test public key", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  const key = createPublicKey({ key: Buffer.from(fixture.key, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(fixture.payload), key, Buffer.from(fixture.signature, "base64")));
  const signed = JSON.parse(fixture.payload);
  assert.equal(signed.format, "rete-update-v1");
  assert.equal(signed.profile, undefined);
  assert.deepEqual(
    Object.keys(signed.assets).sort(),
    [
      "Rete_1.2.3_full_android.apk", "Rete_1.2.3_full_linux-arm64.deb",
      "Rete_1.2.3_full_linux-x64.deb", "Rete_1.2.3_full_macos-arm64.dmg",
      "Rete_1.2.3_full_macos-x64.dmg", "Rete_1.2.3_full_windows-x64-setup.exe",
    ],
  );
  const document = manifestDocument("sqlpxc/rete", "1.2.3", privateKey, asset);
  assert.equal(document.filename, PRIMARY_MANIFEST_NAME);
  const payload = JSON.parse(document.payload);
  assert.equal(payload.format, "rete-update-v1");
  assert.equal(payload.profile, undefined);
  assert.equal(payload.brand_id, undefined);
  for (const name of Object.keys(signed.assets)) {
    assert.deepEqual(payload.assets[name], signed.assets[name], name);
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
  assert.equal(resolveBaseProfile(undefined), "full");
  assert.equal(resolveBaseProfile(""), "full");
  assert.equal(resolveBaseProfile("agent"), "agent");
  assert.throws(() => resolveBaseProfile("relay"));
  assert.throws(() => renderBaseAssetName("1.2.3", "android.apk", "relay"));
});

test("release profile env resolution validates allowlist and conflicts", () => {
  assert.equal(resolveBaseProfileFromEnv({}), "full");
  assert.equal(resolveBaseProfileFromEnv({ RETE_PROFILE: "controller" }), "controller");
  assert.equal(resolveBaseProfileFromEnv({ RETE_PROFILE: "", RETE_BUILD_PROFILE: "agent" }), "agent");
  assert.equal(
    resolveBaseProfileFromEnv({ RETE_PROFILE: " agent ", RETE_BUILD_PROFILE: "agent" }),
    "agent",
  );
  assert.equal(
    resolveBaseProfileFromEnv({ RETE_PROFILE: "controller", RETE_BUILD_PROFILE: "controller" }),
    "controller",
  );
  assert.throws(() => resolveBaseProfileFromEnv({ RETE_PROFILE: "relay" }), /Invalid base build profile: relay/);
  assert.throws(() => resolveBaseProfileFromEnv({ RETE_BUILD_PROFILE: "relay" }), /Invalid base build profile: relay/);
  assert.throws(
    () => resolveBaseProfileFromEnv({ RETE_PROFILE: "controller", RETE_BUILD_PROFILE: "agent" }),
    /RETE_PROFILE=controller conflicts with RETE_BUILD_PROFILE=agent/,
  );
});

test("profile-qualified asset names do not collide across profiles", () => {
  const full = JSON.parse(manifest(repo, "1.2.3", privateKey, asset, undefined, "full").payload);
  const controller = JSON.parse(manifest(repo, "1.2.3", privateKey, asset, undefined, "controller").payload);
  const agent = JSON.parse(manifest(repo, "1.2.3", privateKey, asset, undefined, "agent").payload);
  const fullKeys = Object.keys(full.assets);
  const controllerKeys = Object.keys(controller.assets);
  const agentKeys = Object.keys(agent.assets);
  assert.equal(fullKeys.length, 6);
  assert.equal(controllerKeys.length, 6);
  assert.equal(agentKeys.length, 6);
  assert.equal(new Set([...fullKeys, ...controllerKeys, ...agentKeys]).size, 18);
  for (const key of fullKeys) assert.ok(key.startsWith("Rete_1.2.3_full_"), key);
  for (const key of controllerKeys) assert.ok(key.includes("_controller_"), key);
  for (const key of agentKeys) assert.ok(key.includes("_agent_"), key);
  assert.throws(() => manifest(repo, "1.2.3", privateKey, () => Buffer.alloc(0)));
});

test("release metadata and every installer are covered by the signature", () => {
  const { payload, signature } = manifest(repo, "1.2.3-rc.4", privateKey, asset);
  const signed = JSON.parse(payload);
  assert.equal(signed.format, "rete-update-v1");
  assert.equal(signed.prerelease, true);
  assert.equal(signed.assets["Rete_1.2.3-rc.4_full_android.apk"].size, 3);
  assert.equal(Object.keys(signed.assets).length, 6);
  assert.ok(Object.keys(signed.assets).every((name) => name.startsWith("Rete_1.2.3-rc.4_full_")));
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
    RETE_WHITE_LABEL_CONFIG: "" };
  const run = (...args) => execFileSync(process.execPath, [script, ...args], { env, stdio: "pipe", encoding: "utf8" });
  const primaryOutput = join(tmp, PRIMARY_MANIFEST_NAME);
  run("sign", tmp);
  assert.ok(!existsSync(primaryOutput));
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
  const { payload, signature } = JSON.parse(readFileSync(primaryOutput, "utf8"));
  assert.equal(JSON.parse(payload).format, PRIMARY_MANIFEST_FORMAT);
  assert.ok(verify("sha256", Buffer.from(payload), key, Buffer.from(signature, "base64")));
  assert.deepEqual(
    readdirSync(tmp).filter((name) => name.endsWith("-update.json")),
    [PRIMARY_MANIFEST_NAME],
  );
});

test("build setting env resolution uses RETE names and ignores blanks", () => {
  assert.equal(resolveEnvValue({}, "RETE_X"), undefined);
  assert.equal(resolveEnvValue({ RETE_X: "new" }, "RETE_X"), "new");
  assert.equal(resolveEnvValue({ RETE_X: "" }, "RETE_X"), undefined);
  assert.equal(resolveEnvValue({ RETE_X: "   " }, "RETE_X"), undefined);
});

test("release workflow publishes canonical Rete names", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  assert.match(workflow, /^\s*RETE_PROFILE: full$/m);
  assert.match(workflow, /^\s*RETE_BUILD_PROFILE: full$/m);
  const targets = [
    "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
    "linux-x64.deb", "linux-arm64.deb", "android.apk", "ios.ipa",
  ];
  assert.equal((workflow.match(/\(link "Rete_\$\{v\}_\$\{RETE_PROFILE\}_[^"]+"\)/g) ?? []).length, targets.length);
  for (const target of targets) {
    assert.ok(workflow.includes(`$(link "Rete_\${v}_\${RETE_PROFILE}_${target}")`), target);
  }
  for (const fragment of [
    "Rete_${VERSION}_${RETE_PROFILE}_windows-x64-setup.exe",
    "Rete_${VERSION}_${RETE_PROFILE}_linux-${{ matrix.arch }}.deb",
    "Rete_${VERSION}_${RETE_PROFILE}_macos-${{ matrix.arch }}.dmg",
    "Rete_${VERSION}_${RETE_PROFILE}_android.apk",
    "Rete_${VERSION}_${RETE_PROFILE}_ios.ipa",
  ]) {
    assert.ok(workflow.includes(fragment), fragment);
  }
  assert.equal(renderBaseAssetName("1.2.3", "android.apk", "full"), "Rete_1.2.3_full_android.apk");
});

test("release notes, checksums and manifest keys share the profile-qualified naming rule", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  const targets = [
    "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
    "linux-x64.deb", "linux-arm64.deb", "android.apk", "ios.ipa",
  ];
  const profile = workflow.match(/^\s*RETE_PROFILE:\s*(\S+)\s*$/m)?.[1];
  assert.equal(profile, "full");

  // Every profile/platform/target pair gets a distinct profile-qualified name.
  assert.deepEqual(BASE_PROFILES, ["full", "controller", "agent"]);
  const allNames = new Set();
  for (const current of BASE_PROFILES) {
    for (const target of targets) {
      const name = renderBaseAssetName("1.2.3", target, current);
      assert.ok(name.includes(`_${current}_${target}`), name);
      assert.ok(!allNames.has(name), name);
      allNames.add(name);
    }
  }
  assert.equal(allNames.size, BASE_PROFILES.length * targets.length);

  // Release notes and collect steps derive names from the checked-in template.
  const expectedTemplate = (target) => baseBuildIdentity.update_asset_name
    .replace("{version}", "${v}")
    .replace("{profile}", "${RETE_PROFILE}")
    .replace("{target}", target);
  const notesStart = workflow.indexOf("- name: Release notes");
  assert.ok(notesStart > 0);
  const notesEnd = workflow.indexOf("- uses: docker/setup-buildx-action", notesStart);
  assert.ok(notesEnd > notesStart);
  const notes = workflow.slice(notesStart, notesEnd);
  for (const target of targets) {
    assert.ok(notes.includes(`(link "${expectedTemplate(target)}")`), target);
  }
  // No profile-less legacy asset links or legacy manifest names remain.
  assert.ok(!/Rete_\$\{v\}_(?!\$\{RETE_PROFILE\}_)/.test(workflow));
  assert.ok(!/Rete_\$\{VERSION\}_(?!\$\{RETE_PROFILE\}_)/.test(workflow));
  const legacyBrand = new RegExp(["Air", "hand"].join(""), "i");
  assert.ok(!legacyBrand.test(workflow));
  const manifestNames = workflow.match(/[A-Za-z0-9._-]+-update\.json/g) ?? [];
  assert.ok(manifestNames.length > 0);
  assert.ok(manifestNames.every((name) => name === PRIMARY_MANIFEST_NAME));

  // Manifest keys use the same canonical names for the six installer targets;
  // iOS is a release-page download and is intentionally not in the manifest.
  const payload = JSON.parse(
    manifest(repo, "1.2.3", privateKey, asset, undefined, profile).payload,
  );
  assert.deepEqual(
    Object.keys(payload.assets),
    targets.filter((target) => target !== "ios.ipa")
      .map((target) => renderBaseAssetName("1.2.3", target, profile)),
  );

  // SHA256SUMS.txt is generated in dist after signing, so it covers the
  // manifest and every profile-qualified release asset before upload.
  const signIndex = workflow.indexOf("- name: Sign update manifest");
  const checksumsIndex = workflow.indexOf("- name: Checksums");
  assert.ok(signIndex > 0 && checksumsIndex > signIndex);
  const checksums = workflow.slice(checksumsIndex, notesStart);
  assert.match(checksums, /working-directory:\s*dist/);
  assert.match(checksums, /sha256sum \* > SHA256SUMS\.txt/);
  assert.ok(workflow.includes('gh release upload "$TAG" dist/*'));
});

test("white-label build setting channel binds brand_id and profile", () => {
  const pub = publicKey.export({ format: "der", type: "spki" }).toString("base64");
  const config = {
    schema_version: 1, brand_id: "acme", profile: "full",
    update_channel: "stable-acme-full",
    update_asset_name: "Acme_Remote_{version}_{profile}_{brand}_{target}",
    update_signing_key_id: keyIdFromPublicKey(pub),
  };
  assert.equal(brandOptions(config, pub).channel, "stable-acme-full");
  assert.equal(
    brandOptions({ ...config, profile: "controller", update_channel: "prerelease-acme-controller" }, pub).profile,
    "controller",
  );
  for (const update_channel of [
    "stable-beta-full", "stable-acme-controller", "prerelease-beta-full",
    "acme-full", "stable-acme-full-extra",
  ]) {
    assert.throws(
      () => brandOptions({ ...config, update_channel }, pub),
      /update_channel must bind brand_id and profile/,
      update_channel,
    );
  }
  assert.throws(() => brandOptions({ ...config, brand_id: "" }, pub), /Invalid white-label field: brand_id/);
  assert.throws(() => brandOptions({ ...config, update_asset_name: "" }, pub), /Invalid white-label field: update_asset_name/);
});

test("release workflow uses RETE variables and secrets only", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  for (const line of [
    "RETE_SERVER: ${{ vars.RETE_SERVER }}",
    "RETE_SERVER_FP: ${{ vars.RETE_SERVER_FP }}",
    "RETE_UPDATE_REPO: ${{ vars.RETE_UPDATE_REPO || github.repository }}",
    "RETE_UPDATE_PUBLIC_KEY: ${{ vars.RETE_UPDATE_PUBLIC_KEY }}",
    "KEYSTORE_BASE64: ${{ secrets.RETE_ANDROID_KEYSTORE_BASE64 }}",
    "RETE_KEYSTORE_PASSWORD: ${{ secrets.RETE_ANDROID_KEYSTORE_PASSWORD }}",
    "RETE_KEY_ALIAS: ${{ secrets.RETE_ANDROID_KEY_ALIAS }}",
    "RETE_KEY_PASSWORD: ${{ secrets.RETE_ANDROID_KEY_PASSWORD }}",
    "RETE_UPDATE_PRIVATE_KEY: ${{ secrets.RETE_UPDATE_PRIVATE_KEY }}",
  ]) {
    assert.ok(workflow.includes(line), line);
  }
  assert.match(workflow, /^\s*RETE_KEYSTORE_PASSWORD: /m);
  assert.match(workflow, /^\s*RETE_UPDATE_PRIVATE_KEY: /m);
  assert.ok(!/\|\|\s*secrets\./.test(workflow));
});

test("release CLI: RETE env names only and blank values fail closed", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rete-sign-env-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const pemPath = join(tmp, "new.pem");
  const baseEnv = {
    ...process.env, VERSION: "1.2.3",
    RETE_PROFILE: "", RETE_BUILD_PROFILE: "",
    RETE_UPDATE_REPO: "", RETE_UPDATE_PUBLIC_KEY: "", RETE_UPDATE_PRIVATE_KEY: "",
    RETE_WHITE_LABEL_CONFIG: "",
  };
  const run = (env, ...args) => execFileSync(process.execPath, [script, ...args], {
    env, stdio: "pipe", encoding: "utf8",
  });
  const pub = run(baseEnv, "keygen", pemPath).trim();
  const pem = readFileSync(pemPath, "utf8");
  const names = Object.keys(JSON.parse(manifest("rete/repo", "1.2.3", privateKey, asset).payload).assets);
  for (const name of names) writeFileSync(join(tmp, name), asset());

  // A blank repository name is unset and fails signing.
  assert.throws(() => run({ ...baseEnv, RETE_UPDATE_PUBLIC_KEY: pub, RETE_UPDATE_PRIVATE_KEY: pem }, "sign", tmp));
  // A blank public key with a private key set fails closed.
  assert.throws(() => run({ ...baseEnv, RETE_UPDATE_REPO: "rete/repo", RETE_UPDATE_PRIVATE_KEY: pem }, "sign", tmp));
  // An invalid public key fails validation.
  assert.throws(() => run({ ...baseEnv, RETE_UPDATE_PUBLIC_KEY: "not-a-key" }, "check"));

  const signedEnv = {
    ...baseEnv,
    RETE_UPDATE_REPO: "rete/repo",
    RETE_UPDATE_PUBLIC_KEY: pub,
    RETE_UPDATE_PRIVATE_KEY: pem,
  };
  run(signedEnv, "check");
  run(signedEnv, "sign", tmp);
  const signed = JSON.parse(readFileSync(join(tmp, PRIMARY_MANIFEST_NAME), "utf8"));
  const payload = JSON.parse(signed.payload);
  assert.equal(payload.format, "rete-update-v1");
  assert.equal(payload.repo, "rete/repo");
  const key = createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
  assert.ok(verify("sha256", Buffer.from(signed.payload), key, Buffer.from(signed.signature, "base64")));
  rmSync(join(tmp, PRIMARY_MANIFEST_NAME));

  // White-label check needs a public key and a valid configuration path.
  const configPath = join(tmp, "white-label.json");
  writeFileSync(configPath, JSON.stringify({
    schema_version: 1, brand_id: "acme", profile: "full",
    update_channel: "stable-acme-full",
    update_asset_name: "Acme_{version}_{profile}_{brand}_{target}",
    update_signing_key_id: keyIdFromPublicKey(pub),
  }));
  run({ ...baseEnv, RETE_WHITE_LABEL_CONFIG: configPath, RETE_UPDATE_PUBLIC_KEY: pub }, "check");
  assert.throws(() => run({ ...baseEnv, RETE_WHITE_LABEL_CONFIG: configPath }, "check"));
});

test("the brand update key id matches the client's P-256 raw-point rule", () => {
  const fixture = JSON.parse(readFileSync(new URL("test-update.json", import.meta.url)));
  assert.equal(keyIdFromPublicKey(fixture.key), "6f535f155cc4cf495af8e4cfd037e78b");
});

test("white-label manifest binds brand/profile/channel/key id and rendered assets", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rete-sign-brand-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const baseEnv = { ...process.env, RETE_UPDATE_REPO: repo, VERSION: "1.2.3",
    RETE_PROFILE: "", RETE_BUILD_PROFILE: "" };
  for (const name of [
    "RETE_WHITE_LABEL_CONFIG", "RETE_UPDATE_PUBLIC_KEY", "RETE_UPDATE_PRIVATE_KEY",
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
  const signed = JSON.parse(readFileSync(join(tmp, PRIMARY_MANIFEST_NAME), "utf8"));
  const payload = JSON.parse(signed.payload);
  assert.equal(payload.format, "rete-update-v1");
  assert.equal(payload.brand_id, "acme");
  assert.equal(payload.profile, "full");
  assert.equal(payload.channel, "stable-acme-full");
  assert.equal(payload.signing_key_id, config.update_signing_key_id);
  assert.deepEqual(Object.keys(payload.assets), names);
  assert.ok(verify("sha256", Buffer.from(signed.payload), key, Buffer.from(signed.signature, "base64")));
  assert.deepEqual(
    readdirSync(tmp).filter((name) => name.endsWith("-update.json")),
    [PRIMARY_MANIFEST_NAME],
  );
  // Wrong brand key id is rejected before signing.
  const mismatch = { ...config, update_signing_key_id: "0".repeat(32) };
  writeFileSync(configPath, JSON.stringify(mismatch));
  assert.throws(() => run("check"));
  assert.throws(() => brandOptions(mismatch, pub));
});

test("desktop-only white-label manifests cover P3 desktop assets without mobile", () => {
  assert.deepEqual(DESKTOP_PLATFORMS, [
    "windows-x64-setup.exe", "macos-arm64.dmg", "macos-x64.dmg",
    "linux-x64.deb", "linux-arm64.deb",
  ]);
  const brand = {
    brand_id: "acme", profile: "full", channel: "stable-acme-full",
    asset_template: "Acme_Remote_{version}_{profile}_{brand}_{target}",
    signing_key_id: "1234567890abcdef1234567890abcdef",
  };
  const payload = JSON.parse(
    manifest(repo, "1.2.3", privateKey, asset, brand, "full", DESKTOP_PLATFORMS).payload,
  );
  const names = Object.keys(payload.assets);
  assert.equal(names.length, 5);
  assert.ok(names.every((name) => !name.endsWith(".apk")), names.join(","));
  assert.ok(names.includes("Acme_Remote_1.2.3_full_acme_windows-x64-setup.exe"));
});

test("release workflow wires per-brand white-label desktop jobs and keys", () => {
  const workflow = readFileSync(new URL("../workflows/release.yml", import.meta.url), "utf8");
  for (const fragment of [
    "node .github/scripts/white-label-release.mjs prepare --out \"$GITHUB_OUTPUT\"",
    "white-label-windows:",
    "white-label-linux:",
    "white-label-macos:",
    "white-label-release:",
    "RETE_WHITE_LABEL_CONFIG: ${{ matrix.config }}",
    "RETE_WHITE_LABEL_DESKTOP_ONLY: \"1\"",
    "RETE_WHITE_LABEL_UPDATE_PUBLIC_KEY_{0}",
    "RETE_WHITE_LABEL_UPDATE_PRIVATE_KEY_{0}",
    "white-label-${{ matrix.brand }}-${{ matrix.profile }}-",
  ]) {
    assert.ok(workflow.includes(fragment), fragment);
  }
  // P3 desktop-first scope: the white-label build/publish jobs do not build mobile.
  for (const job of ["white-label-windows:", "white-label-linux:", "white-label-macos:"]) {
    const start = workflow.indexOf(job);
    const end = workflow.indexOf("\n  ", start + job.length);
    const body = workflow.slice(start, end);
    for (const forbidden of ["android", "ios-unsigned", "assembleRelease", "build-ipa"]) {
      assert.ok(!body.includes(forbidden), `${job} must stay desktop-only (${forbidden})`);
    }
  }
});

test("release CLI signs desktop-only white-label manifests when flagged", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "rete-sign-brand-desktop-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("sign-update.mjs", import.meta.url));
  const baseEnv = { ...process.env, VERSION: "1.2.3", RETE_PROFILE: "", RETE_BUILD_PROFILE: "",
    RETE_UPDATE_REPO: repo };
  for (const name of ["RETE_WHITE_LABEL_CONFIG", "RETE_UPDATE_PUBLIC_KEY", "RETE_UPDATE_PRIVATE_KEY", "RETE_WHITE_LABEL_DESKTOP_ONLY"]) {
    delete baseEnv[name];
  }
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
  const names = DESKTOP_PLATFORMS.map((target) => renderAssetName(config.update_asset_name, {
    brand: config.brand_id, profile: config.profile, version: "1.2.3", target,
  }));
  for (const name of names) writeFileSync(join(tmp, name), asset());
  execFileSync(process.execPath, [script, "sign", tmp], {
    env: {
      ...baseEnv,
      RETE_UPDATE_PUBLIC_KEY: pub,
      RETE_UPDATE_PRIVATE_KEY: readFileSync(pem, "utf8"),
      RETE_WHITE_LABEL_CONFIG: configPath,
      RETE_WHITE_LABEL_DESKTOP_ONLY: "1",
    },
    stdio: "pipe",
  });
  const payload = JSON.parse(JSON.parse(readFileSync(join(tmp, PRIMARY_MANIFEST_NAME), "utf8")).payload);
  assert.deepEqual(Object.keys(payload.assets).sort(), [...names].sort());
  assert.equal(Object.keys(payload.assets).length, 5);
});
