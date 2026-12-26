// Platform build-plan resolution tests (M2/M4 identifier single source).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  BASE,
  fieldValue,
  gradleProperties,
  resolveBaseProfile,
  resolveEnvValue,
  resolvePlanPath,
  resolveWhiteLabel,
  validatePlan,
  xcodeArgs,
} from "./white-label-config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "white-label-config.mjs");
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);

const PLAN = {
  brandId: "acme",
  profile: "full",
  displayName: "Acme Remote",
  iconAsset: "assets/brand/acme-icon.png",
  logoAsset: "assets/brand/acme-logo.png",
  theme: {
    light: { background: "#ffffff" },
    dark: { background: "#101418" },
  },
  bundleId: "com.acme.remote",
  applicationId: "com.acme.remote.android",
  dataPath: "acme_remote",
  serviceIdentifier: "Acme_Remote_Service",
  virtualDeviceIdentifier: "acme_remote_display",
  updateChannel: "stable-acme-full",
  updateAssetName: "Acme_Remote_{version}_{profile}_{brand}_{target}",
  updateSigningKeyId: "1234567890abcdef1234567890abcdef",
  defaultServer: "relay.acme.example:4433",
  assets: { iconFile: "icon.png", logoFile: "logo.png" },
};

function tempPlanDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "white-label-platform-"));
  const assets = path.join(dir, "assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(path.join(assets, "icon.png"), PNG_SIGNATURE);
  writeFileSync(path.join(assets, "logo.png"), PNG_SIGNATURE);
  writeFileSync(path.join(dir, "plan.json"), JSON.stringify(PLAN));
  return dir;
}

const BASE_JSON_PATH = path.resolve(HERE, "..", "..", "client", "build-identity.json");

function baseIdentityConfig() {
  return JSON.parse(readFileSync(BASE_JSON_PATH, "utf8"));
}

function writeBaseIdentity(dir, overrides = {}) {
  const file = path.join(dir, "base-identity.json");
  writeFileSync(file, JSON.stringify({ ...baseIdentityConfig(), ...overrides }));
  return file;
}

test("base resolution derives Rete product/update values and legacy D1 identifiers from build-identity.json", () => {
  const config = baseIdentityConfig();
  const base = resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: BASE_JSON_PATH });
  assert.equal(base.planned, false);
  assert.equal(base.displayName, config.product_name);
  assert.equal(base.displayName, "Rete");
  assert.equal(base.applicationId, config.application_id);
  assert.equal(base.applicationId, "app.airhand.android");
  assert.equal(base.bundleId, config.bundle_id);
  assert.equal(base.bundleId, "app.airhand.client");
  assert.equal(base.iosBundleId, "app.airhand.ios");
  assert.equal(base.dataPath, config.data_path);
  assert.equal(base.dataPath, "airhand");
  assert.equal(base.serviceIdentifier, config.service_identifier);
  assert.equal(base.serviceIdentifier, "Airhand");
  assert.equal(base.virtualDeviceIdentifier, config.virtual_device_identifier);
  assert.equal(base.virtualDeviceIdentifier, "airhand-virtual-display");
  assert.equal(base.defaultServer, config.default_server);
  assert.equal(base.defaultServer, "127.0.0.1:4433");
  assert.equal(base.updateChannel, config.update_channel_prefix);
  assert.equal(base.updateChannel, "stable");
  assert.equal(base.updateAssetName, config.update_asset_name);
  assert.equal(base.updateAssetName, "Rete_{version}_{profile}_{target}");
  assert.equal(base.profile, "full");
  assert.equal(base.iconPath, null);

  const gradle = gradleProperties(base);
  assert.match(gradle, /^planned=false$/m);
  assert.match(gradle, /^displayName=Rete$/m);
  assert.match(gradle, /^applicationId=app\.airhand\.android$/m);
  assert.match(gradle, /^dataPath=airhand$/m);
  assert.match(gradle, /^serviceIdentifier=Airhand$/m);
  assert.match(gradle, /^virtualDeviceIdentifier=airhand-virtual-display$/m);
  assert.match(gradle, /^defaultServer=127\.0\.0\.1:4433$/m);
  assert.match(gradle, /^profile=full$/m);
  assert.match(gradle, /^updateChannel=stable$/m);
  assert.match(gradle, /^updateAssetName=Rete_\{version\}_\{profile\}_\{target\}$/m);
  assert.match(gradle, /^manifestIcon=@mipmap\/ic_launcher$/m);

  const xcode = xcodeArgs(base);
  for (const prefix of ["RETE", "AIRHAND"]) {
    assert.match(xcode, new RegExp(`^${prefix}_BUNDLE_ID=app\\.airhand\\.ios$`, "m"));
    assert.match(xcode, new RegExp(`^${prefix}_DISPLAY_NAME=Rete$`, "m"));
    assert.match(xcode, new RegExp(`^${prefix}_DATA_PATH=airhand$`, "m"));
    assert.match(xcode, new RegExp(`^${prefix}_UPDATE_CHANNEL=stable$`, "m"));
    assert.match(xcode, new RegExp(`^${prefix}_UPDATE_PROFILE=full$`, "m"));
    assert.match(xcode, new RegExp(`^${prefix}_UPDATE_ASSET_NAME=Rete_\\{version\\}_\\{profile\\}_\\{target\\}$`, "m"));
    assert.match(xcode, new RegExp(`^${prefix}_LOGO_NAME=Logo$`, "m"));
  }
  assert.match(xcode, /^ASSETCATALOG_COMPILER_APPICON_NAME=AppIcon$/m);
});

test("base mobile profile reads RETE_PROFILE/RETE_BUILD_PROFILE with AIRHAND fallback and fails closed", () => {
  const base = resolveWhiteLabel({
    planPathRaw: "",
    baseIdentityPathRaw: BASE_JSON_PATH,
    env: {},
  });
  assert.equal(base.profile, "full");

  for (const [env, expected] of [
    [{ RETE_PROFILE: "controller" }, "controller"],
    [{ RETE_BUILD_PROFILE: "agent" }, "agent"],
    [{ RETE_PROFILE: " agent ", RETE_BUILD_PROFILE: "agent" }, "agent"],
    [{ RETE_PROFILE: "", RETE_BUILD_PROFILE: "controller" }, "controller"],
    [{ RETE_PROFILE: "controller", AIRHAND_PROFILE: "agent" }, "controller"],
    [{ RETE_PROFILE: "", RETE_BUILD_PROFILE: "   ", AIRHAND_PROFILE: "agent" }, "agent"],
    [{ AIRHAND_PROFILE: "controller" }, "controller"],
    [{ AIRHAND_BUILD_PROFILE: "agent" }, "agent"],
    [{ AIRHAND_PROFILE: " agent ", AIRHAND_BUILD_PROFILE: "agent" }, "agent"],
    [{ AIRHAND_PROFILE: "", AIRHAND_BUILD_PROFILE: "controller" }, "controller"],
  ]) {
    const resolved = resolveWhiteLabel({
      planPathRaw: "",
      baseIdentityPathRaw: BASE_JSON_PATH,
      env,
    });
    assert.equal(resolved.profile, expected);
    assert.match(gradleProperties(resolved), new RegExp(`^profile=${expected}$`, "m"));
    assert.match(xcodeArgs(resolved), new RegExp(`^RETE_UPDATE_PROFILE=${expected}$`, "m"));
    assert.match(xcodeArgs(resolved), new RegExp(`^AIRHAND_UPDATE_PROFILE=${expected}$`, "m"));
  }
  assert.deepEqual(resolveBaseProfile({}), "full");
  assert.equal(resolveEnvValue({}, "RETE_X", "AIRHAND_X"), undefined);
  assert.equal(resolveEnvValue({ AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "legacy");
  assert.equal(resolveEnvValue({ RETE_X: "new", AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "new");
  assert.equal(resolveEnvValue({ RETE_X: "  ", AIRHAND_X: "legacy" }, "RETE_X", "AIRHAND_X"), "legacy");

  assert.throws(
    () => resolveBaseProfile({ RETE_PROFILE: "relay" }),
    /invalid build profile in RETE_PROFILE: relay \(expected one of full, controller, agent\)/,
  );
  assert.throws(
    () => resolveBaseProfile({ AIRHAND_PROFILE: "relay" }),
    /invalid build profile in AIRHAND_PROFILE: relay \(expected one of full, controller, agent\)/,
  );
  assert.throws(
    () => resolveBaseProfile({ AIRHAND_BUILD_PROFILE: "web-console" }),
    /invalid build profile in AIRHAND_BUILD_PROFILE: web-console/,
  );
  assert.throws(
    () => resolveBaseProfile({ RETE_PROFILE: "controller", RETE_BUILD_PROFILE: "agent" }),
    /RETE_PROFILE=controller conflicts with RETE_BUILD_PROFILE=agent/,
  );
  assert.throws(
    () => resolveBaseProfile({ RETE_PROFILE: "controller", AIRHAND_BUILD_PROFILE: "agent" }),
    /RETE_PROFILE=controller conflicts with AIRHAND_BUILD_PROFILE=agent/,
  );
  assert.throws(
    () => resolveBaseProfile({ AIRHAND_PROFILE: "controller", AIRHAND_BUILD_PROFILE: "agent" }),
    /AIRHAND_PROFILE=controller conflicts with AIRHAND_BUILD_PROFILE=agent/,
  );
  assert.throws(
    () => resolveBaseProfile({ AIRHAND_PROFILE: "controller", AIRHAND_BUILD_PROFILE: "relay" }),
    /invalid build profile in AIRHAND_BUILD_PROFILE: relay/,
  );
  assert.throws(
    () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: BASE_JSON_PATH, env: { AIRHAND_PROFILE: "bogus" } }),
    /invalid build profile/,
  );

  const cleanEnv = {
    ...process.env,
    RETE_WHITE_LABEL_PLAN: "",
    RETE_BUILD_IDENTITY: "",
    RETE_PROFILE: "",
    RETE_BUILD_PROFILE: "",
    AIRHAND_WHITE_LABEL_PLAN: "",
    AIRHAND_BUILD_IDENTITY: "",
    AIRHAND_PROFILE: "controller",
    AIRHAND_BUILD_PROFILE: "",
  };
  const gradleCli = spawnSync(process.execPath, [CLI, "gradle-properties"], {
    encoding: "utf8",
    env: cleanEnv,
  });
  assert.equal(gradleCli.status, 0, gradleCli.stderr);
  assert.match(gradleCli.stdout, /^profile=controller$/m);
  assert.match(gradleCli.stdout, /^updateAssetName=Rete_\{version\}_\{profile\}_\{target\}$/m);

  const xcodeCli = spawnSync(process.execPath, [CLI, "xcode-args"], {
    encoding: "utf8",
    env: cleanEnv,
  });
  assert.equal(xcodeCli.status, 0, xcodeCli.stderr);
  assert.match(xcodeCli.stdout, /^RETE_UPDATE_PROFILE=controller$/m);
  assert.match(xcodeCli.stdout, /^AIRHAND_UPDATE_PROFILE=controller$/m);

  const badCli = spawnSync(process.execPath, [CLI, "gradle-properties"], {
    encoding: "utf8",
    env: { ...cleanEnv, RETE_PROFILE: "relay" },
  });
  assert.notEqual(badCli.status, 0);
  assert.match(badCli.stderr, /white-label config: invalid build profile in RETE_PROFILE: relay/);

  const badLegacyCli = spawnSync(process.execPath, [CLI, "gradle-properties"], {
    encoding: "utf8",
    env: { ...cleanEnv, RETE_PROFILE: "", AIRHAND_PROFILE: "relay" },
  });
  assert.notEqual(badLegacyCli.status, 0);
  assert.match(badLegacyCli.stderr, /white-label config: invalid build profile in AIRHAND_PROFILE: relay/);

  const conflictCli = spawnSync(process.execPath, [CLI, "xcode-args"], {
    encoding: "utf8",
    env: { ...cleanEnv, RETE_BUILD_PROFILE: "agent" },
  });
  assert.notEqual(conflictCli.status, 0);
  assert.match(conflictCli.stderr, /AIRHAND_PROFILE=controller conflicts with RETE_BUILD_PROFILE=agent/);

  const legacyConflictCli = spawnSync(process.execPath, [CLI, "xcode-args"], {
    encoding: "utf8",
    env: { ...cleanEnv, RETE_PROFILE: "", AIRHAND_BUILD_PROFILE: "agent" },
  });
  assert.notEqual(legacyConflictCli.status, 0);
  assert.match(legacyConflictCli.stderr, /AIRHAND_PROFILE=controller conflicts with AIRHAND_BUILD_PROFILE=agent/);

  // White-label plans keep their own validated brand/profile/channel binding.
  const dir = tempPlanDir();
  try {
    const planned = resolveWhiteLabel({
      planPathRaw: path.join(dir, "plan.json"),
      env: { RETE_PROFILE: "controller" },
    });
    assert.equal(planned.planned, true);
    assert.equal(planned.profile, "full");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("changing base identity JSON changes resolved base defaults and CLI values", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "white-label-base-"));
  try {
    const basePath = writeBaseIdentity(dir, {
      product_name: "Orbit",
      bundle_id: "com.orbit.client",
      application_id: "com.orbit.android",
      data_path: "orbit",
      service_identifier: "OrbitService",
      virtual_device_identifier: "orbit-display",
      default_server: "relay.orbit.example:4433",
      update_channel_prefix: "prerelease",
      update_asset_name: "Orbit_{version}_{target}",
    });
    const base = resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: basePath });
    assert.equal(base.planned, false);
    assert.equal(base.displayName, "Orbit");
    assert.equal(base.bundleId, "com.orbit.client");
    assert.equal(base.iosBundleId, "com.orbit.ios");
    assert.equal(base.applicationId, "com.orbit.android");
    assert.equal(base.dataPath, "orbit");
    assert.equal(base.serviceIdentifier, "OrbitService");
    assert.equal(base.virtualDeviceIdentifier, "orbit-display");
    assert.equal(base.defaultServer, "relay.orbit.example:4433");
    assert.equal(base.updateChannel, "prerelease");
    assert.equal(base.updateAssetName, "Orbit_{version}_{target}");

    const gradle = gradleProperties(base);
    assert.match(gradle, /^displayName=Orbit$/m);
    assert.match(gradle, /^applicationId=com\.orbit\.android$/m);
    assert.match(gradle, /^dataPath=orbit$/m);
    assert.match(gradle, /^serviceIdentifier=OrbitService$/m);
    assert.match(gradle, /^virtualDeviceIdentifier=orbit-display$/m);
    assert.match(gradle, /^defaultServer=relay\.orbit\.example:4433$/m);
    assert.match(gradle, /^updateChannel=prerelease$/m);
    assert.match(gradle, /^updateAssetName=Orbit_\{version\}_\{target\}$/m);

    const xcode = xcodeArgs(base);
    assert.match(xcode, /^RETE_BUNDLE_ID=com\.orbit\.ios$/m);
    assert.match(xcode, /^AIRHAND_BUNDLE_ID=com\.orbit\.ios$/m);
    assert.match(xcode, /^RETE_DISPLAY_NAME=Orbit$/m);
    assert.match(xcode, /^AIRHAND_DISPLAY_NAME=Orbit$/m);
    assert.match(xcode, /^RETE_DATA_PATH=orbit$/m);
    assert.match(xcode, /^AIRHAND_DATA_PATH=orbit$/m);
    assert.match(xcode, /^RETE_UPDATE_CHANNEL=prerelease$/m);
    assert.match(xcode, /^AIRHAND_UPDATE_CHANNEL=prerelease$/m);
    assert.match(xcode, /^RETE_UPDATE_ASSET_NAME=Orbit_\{version\}_\{target\}$/m);
    assert.match(xcode, /^AIRHAND_UPDATE_ASSET_NAME=Orbit_\{version\}_\{target\}$/m);

    const cli = spawnSync(
      process.execPath,
      [CLI, "value", "--base-identity", basePath, "--field", "iosBundleId"],
      { encoding: "utf8", env: { ...process.env, RETE_WHITE_LABEL_PLAN: "", AIRHAND_WHITE_LABEL_PLAN: "" } },
    );
    assert.equal(cli.status, 0, cli.stderr);
    assert.equal(cli.stdout.trim(), "com.orbit.ios");

    const envCli = spawnSync(
      process.execPath,
      [CLI, "value", "--field", "displayName"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RETE_WHITE_LABEL_PLAN: "",
          AIRHAND_WHITE_LABEL_PLAN: "",
          RETE_BUILD_IDENTITY: basePath,
          AIRHAND_BUILD_IDENTITY: "",
        },
      },
    );
    assert.equal(envCli.status, 0, envCli.stderr);
    assert.equal(envCli.stdout.trim(), "Orbit");

    const planDir = tempPlanDir();
    try {
      const planned = resolveWhiteLabel({
        planPathRaw: path.join(planDir, "plan.json"),
        baseIdentityPathRaw: basePath,
      });
      assert.equal(planned.planned, true);
      assert.equal(planned.displayName, "Acme Remote");
      assert.equal(planned.applicationId, "com.acme.remote.android");
      assert.equal(planned.bundleId, "com.acme.remote");
      assert.equal(planned.iosBundleId, "com.acme.remote");
    } finally {
      rmSync(planDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("empty, missing and invalid base identity JSON fail clearly", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "white-label-base-bad-"));
  const script = path.join(dir, "base.json");
  try {
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: path.join(dir, "missing.json") }),
      /base build identity not found/,
    );
    writeFileSync(script, "");
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /base build identity .* is empty/,
    );
    writeFileSync(script, "{ not json");
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /cannot parse base build identity/,
    );
    writeFileSync(script, "[]");
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /invalid base build identity .* must be a JSON object/,
    );

    const base = baseIdentityConfig();
    const write = (value) => writeFileSync(script, JSON.stringify(value));
    const withoutProduct = { ...base };
    delete withoutProduct.product_name;
    write(withoutProduct);
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /field product_name is missing or empty/,
    );
    write({ ...base, extra_field: true });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /unknown field\(s\): extra_field/,
    );
    write({ ...base, schema_version: 2 });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /field schema_version must be 1/,
    );
    write({ ...base, bundle_id: "notdns" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /field bundle_id must be a reverse-DNS identifier/,
    );
    write({ ...base, default_server: "127.0.0.1:0" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /field default_server has an invalid port/,
    );
    write({ ...base, update_channel_prefix: "beta" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /field update_channel_prefix must be stable or prerelease/,
    );
    write({ ...base, update_asset_name: "Orbit_{version}" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /field update_asset_name must include \{target\}/,
    );
    write({ ...base, update_asset_name: "Orbit_{version}-{profile}_{target}" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /placeholder \{profile\} must be separated/,
    );
    write({ ...base, update_asset_name: "Orbit_{version}_{profile}_{profile}_{target}" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /repeats a placeholder: \{profile\}/,
    );
    write({ ...base, update_asset_name: "Orbit_{version}_{brand}_{target}" });
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }),
      /uses an unknown placeholder: \{brand\}/,
    );
    // Legacy template without {profile} remains valid, and profile-qualified
    // templates render for controller/agent in mobile builds too.
    write({ ...base, update_asset_name: "Orbit_{version}_{target}" });
    assert.equal(
      resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }).updateAssetName,
      "Orbit_{version}_{target}",
    );
    write({ ...base, update_asset_name: "Orbit_{profile}_{version}_{target}" });
    assert.equal(
      resolveWhiteLabel({ planPathRaw: "", baseIdentityPathRaw: script }).updateAssetName,
      "Orbit_{profile}_{version}_{target}",
    );

    write(withoutProduct);
    const cli = spawnSync(
      process.execPath,
      [CLI, "gradle-properties", "--base-identity", script],
      { encoding: "utf8", env: { ...process.env, RETE_WHITE_LABEL_PLAN: "", AIRHAND_WHITE_LABEL_PLAN: "" } },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /white-label config: invalid base build identity/);
    assert.match(cli.stderr, /product_name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one plan resolves Android, iOS and web identity fields", () => {
  const dir = tempPlanDir();
  try {
    const resolved = resolveWhiteLabel({ planPathRaw: path.join(dir, "plan.json") });
    assert.equal(resolved.planned, true);
    assert.equal(resolved.displayName, "Acme Remote");
    assert.equal(resolved.applicationId, "com.acme.remote.android");
    assert.equal(resolved.bundleId, "com.acme.remote");
    assert.equal(resolved.dataPath, "acme_remote");
    assert.equal(resolved.serviceIdentifier, "Acme_Remote_Service");
    assert.equal(resolved.virtualDeviceIdentifier, "acme_remote_display");
    assert.equal(resolved.defaultServer, "relay.acme.example:4433");
    assert.equal(resolved.updateChannel, "stable-acme-full");
    assert.equal(resolved.updateAssetName, PLAN.updateAssetName);
    assert.equal(resolved.updateSigningKeyId, PLAN.updateSigningKeyId);
    assert.equal(resolved.iconBackground, "#ffffff");
    assert.equal(resolved.iconPath, path.join(dir, "assets", "icon.png"));
    assert.equal(resolved.logoPath, path.join(dir, "assets", "logo.png"));

    const gradle = gradleProperties(resolved);
    assert.match(gradle, /^applicationId=com\.acme\.remote\.android$/m);
    assert.match(gradle, /^displayName=Acme Remote$/m);
    assert.match(gradle, /^defaultServer=relay\.acme\.example:4433$/m);
    assert.match(gradle, /^updateChannel=stable-acme-full$/m);
    assert.match(gradle, /^manifestIcon=@mipmap\/ic_launcher_white_label$/m);
    assert.match(gradle, new RegExp(`^iconPath=${resolved.iconPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));

    const xcode = xcodeArgs(resolved);
    for (const prefix of ["RETE", "AIRHAND"]) {
      assert.match(xcode, new RegExp(`^${prefix}_BUNDLE_ID=com\\.acme\\.remote$`, "m"));
      assert.match(xcode, new RegExp(`^${prefix}_DISPLAY_NAME=Acme Remote$`, "m"));
      assert.match(xcode, new RegExp(`^${prefix}_DATA_PATH=acme_remote$`, "m"));
      assert.match(xcode, new RegExp(`^${prefix}_BRAND_ID=acme$`, "m"));
      assert.match(xcode, new RegExp(`^${prefix}_UPDATE_CHANNEL=stable-acme-full$`, "m"));
      assert.match(xcode, new RegExp(`^${prefix}_UPDATE_SIGNING_KEY_ID=1234567890abcdef1234567890abcdef$`, "m"));
      assert.match(xcode, new RegExp(`^${prefix}_LOGO_NAME=Logo$`, "m"));
    }

    assert.equal(fieldValue(resolved, "defaultServer"), "relay.acme.example:4433");
    assert.equal(fieldValue(resolved, "bundleId"), "com.acme.remote");
    assert.equal(fieldValue(resolved, "iosBundleId"), "com.acme.remote");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("xcode-args stages the plan icon and logo for the asset catalog", () => {
  const dir = tempPlanDir();
  const stageRoot = path.join(dir, "ios");
  try {
    const resolved = resolveWhiteLabel({ planPathRaw: path.join(dir, "plan.json") });
    const xcode = xcodeArgs(resolved, { stageRoot });
    assert.match(xcode, /^RETE_LOGO_NAME=WhiteLabelLogo$/m);
    assert.match(xcode, /^AIRHAND_LOGO_NAME=WhiteLabelLogo$/m);
    assert.match(xcode, /^ASSETCATALOG_COMPILER_APPICON_NAME=WhiteLabelIcon$/m);

    const iconDir = path.join(stageRoot, "Rete/Assets.xcassets/WhiteLabelIcon.appiconset");
    assert.ok(existsSync(path.join(iconDir, "icon-1024.png")));
    const iconContents = JSON.parse(readFileSync(path.join(iconDir, "Contents.json"), "utf8"));
    assert.equal(iconContents.images[0].filename, "icon-1024.png");
    assert.equal(iconContents.images[0].size, "1024x1024");

    const logoDir = path.join(stageRoot, "Rete/Assets.xcassets/WhiteLabelLogo.imageset");
    assert.ok(existsSync(path.join(logoDir, "Logo.png")));
    assert.deepEqual(readFileSync(path.join(logoDir, "Logo.png")), readFileSync(path.join(dir, "assets/logo.png")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan validation rejects missing fields and assets", () => {
  const dir = tempPlanDir();
  try {
    const planPath = path.join(dir, "plan.json");
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: path.join(dir, "missing.json") }),
      /not found/,
    );
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: planPath, assetsDir: path.join(dir, "empty") }),
      /icon asset not found/,
    );
    assert.throws(() => validatePlan({ ...PLAN, applicationId: "" }), /applicationId/);
    assert.throws(() => validatePlan({ ...PLAN, updateSigningKeyId: "xyz" }), /updateSigningKeyId/);
    assert.throws(() => validatePlan({ ...PLAN, assets: { iconFile: "../icon.png" } }), /plain file name/);
    assert.throws(() => validatePlan({ ...PLAN, assets: { iconFile: "icon.png", logoFile: null } }), /logoAsset/);

    const renamed = { ...PLAN, displayName: "Acme\u00a0Remote" };
    assert.equal(validatePlan(renamed).displayName, "Acme\u00a0Remote");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan validation rejects zero keys and inconsistent brand, profile, channel and template values", () => {
  assert.throws(
    () => validatePlan({ ...PLAN, updateSigningKeyId: "0".repeat(32) }),
    /updateSigningKeyId.*all zeros/,
  );
  assert.equal(
    validatePlan({
      ...PLAN,
      updateSigningKeyId: "00000000000000000000000000000001",
    }).updateSigningKeyId,
    "00000000000000000000000000000001",
  );

  for (const brandId of ["Acme", "acme-", "-acme", "acme_remote", "a".repeat(33)]) {
    assert.throws(() => validatePlan({ ...PLAN, brandId }), /brandId/);
  }
  assert.throws(
    () => validatePlan({ ...PLAN, brandId: "airhand" }),
    /brandId.*reserved/,
  );
  assert.throws(
    () => validatePlan({ ...PLAN, profile: "dev" }),
    /field profile must be one of/,
  );

  for (const [updateChannel, pattern] of [
    ["beta-acme-full", /must start with "stable-" or "prerelease-"/],
    ["acme-full", /must start with "stable-" or "prerelease-"/],
    ["stable-acme-agent", /must end with "-full"/],
    ["stable-other-full", /must be "stable-acme-full"/],
    [`stable-${"a".repeat(130)}-full`, /too long/],
  ]) {
    assert.throws(() => validatePlan({ ...PLAN, updateChannel }), pattern);
  }

  for (const [updateAssetName, pattern] of [
    ["Acme_Remote_{version}_{profile}_{target}", /must include \{brand\}/],
    ["Acme_Remote_{version}_{brand}_{target}", /must include \{profile\}/],
    ["Acme_Remote_{profile}_{brand}_{target}", /must include \{version\}/],
    ["Acme_Remote_{version}_{profile}_{brand}", /must include \{target\}/],
    [
      "Acme_Remote_{version}_{profile}_{brand}_{platform}",
      /unknown placeholder: \{platform\}/,
    ],
    [
      "Acme_Remote_{version}_{profile}_{brand}_{brand}",
      /repeats a placeholder: \{brand\}/,
    ],
    [
      "Acme_Remote_{version}{target}_{profile}_{brand}",
      /adjacent placeholders/,
    ],
    [
      "Acme_Remote_{version}_{profile}_{brand}X_{target}",
      /placeholder \{brand\} must be separated/,
    ],
    [
      "Acme_Remote_{version}X{profile}_{brand}_{target}",
      /placeholder \{profile\} must be separated/,
    ],
    [
      `Acme_${"a".repeat(130)}_{version}_{profile}_{brand}_{target}`,
      /too long/,
    ],
    ["Acme/{version}_{profile}_{brand}_{target}", /invalid format/],
  ]) {
    assert.throws(() => validatePlan({ ...PLAN, updateAssetName }), pattern);
  }

  const validVariant = validatePlan({
    ...PLAN,
    profile: "web-console",
    updateChannel: "prerelease-acme-web-console",
    updateAssetName: "{brand}.{version}.{profile}.{target}",
  });
  assert.equal(validVariant.profile, "web-console");
  assert.equal(validVariant.updateChannel, "prerelease-acme-web-console");
  assert.equal(
    validVariant.updateAssetName,
    "{brand}.{version}.{profile}.{target}",
  );
});

test("relative plan paths resolve against cwd or repository root", () => {
  const dir = tempPlanDir();
  try {
    const originalCwd = process.cwd();
    process.chdir(dir);
    const resolved = resolvePlanPath("plan.json", dir, HERE);
    assert.equal(resolved, path.join(dir, "plan.json"));
    process.chdir(originalCwd);
    assert.throws(() => resolvePlanPath("nowhere/plan.json", dir, HERE), /not found/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI exposes resolved values and fails on invalid plans", () => {
  const dir = tempPlanDir();
  try {
    const result = spawnSync(
      process.execPath,
      [CLI, "value", "--plan", path.join(dir, "plan.json"), "--field", "applicationId"],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "com.acme.remote.android");

    const bad = spawnSync(
      process.execPath,
      [CLI, "gradle-properties", "--plan", path.join(dir, "missing.json")],
      { encoding: "utf8" },
    );
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /white-label config: white-label plan not found/);

    const baseResult = spawnSync(
      process.execPath,
      [CLI, "gradle-properties"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RETE_WHITE_LABEL_PLAN: "",
          RETE_BUILD_IDENTITY: "",
          AIRHAND_WHITE_LABEL_PLAN: "",
          AIRHAND_BUILD_IDENTITY: "",
        },
      },
    );
    assert.equal(baseResult.status, 0, baseResult.stderr);
    assert.match(baseResult.stdout, /^displayName=Rete$/m);
    assert.match(baseResult.stdout, /^updateChannel=stable$/m);
    assert.match(baseResult.stdout, /^updateAssetName=Rete_\{version\}_\{profile\}_\{target\}$/m);
    assert.equal(BASE.iosBundleId, "app.airhand.ios");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI rejects missing and blank option values instead of falling back", () => {
  const dir = tempPlanDir();
  try {
    const planPath = path.join(dir, "plan.json");
    const cleanEnv = {
      ...process.env,
      RETE_WHITE_LABEL_PLAN: "",
      RETE_BUILD_IDENTITY: "",
      AIRHAND_WHITE_LABEL_PLAN: "",
      AIRHAND_BUILD_IDENTITY: "",
    };
    const missingCases = [
      ["gradle-properties", "--plan"],
      ["gradle-properties", "--base-identity"],
      ["xcode-args", "--stage-root"],
      ["gradle-properties", "--assets-dir"],
      ["gradle-properties", "--root"],
      ["value", "--field"],
    ];
    for (const args of missingCases) {
      const option = args[args.length - 1];
      const result = spawnSync(process.execPath, [CLI, ...args], {
        encoding: "utf8",
        env: cleanEnv,
      });
      assert.notEqual(result.status, 0, `${args.join(" ")} should fail`);
      assert.match(result.stderr, new RegExp(`missing value for ${option}`));
      assert.match(result.stderr, /usage: white-label-config\.mjs/);
      assert.equal(result.stdout, "");
    }

    for (const args of missingCases) {
      const option = args[args.length - 1];
      for (const value of ["", "   "]) {
        const result = spawnSync(process.execPath, [CLI, ...args, value], {
          encoding: "utf8",
          env: cleanEnv,
        });
        assert.notEqual(
          result.status,
          0,
          `${args.join(" ")} ${JSON.stringify(value)} should fail`,
        );
        assert.match(result.stderr, new RegExp(`blank value for ${option}`));
        assert.match(result.stderr, /usage: white-label-config\.mjs/);
        assert.equal(result.stdout, "");
      }
    }

    const followedByOption = spawnSync(
      process.execPath,
      [CLI, "gradle-properties", "--plan", "--field", "displayName"],
      { encoding: "utf8", env: cleanEnv },
    );
    assert.notEqual(followedByOption.status, 0);
    assert.match(followedByOption.stderr, /missing value for --plan/);
    assert.match(followedByOption.stderr, /usage: white-label-config\.mjs/);

    // An explicit blank --plan must error rather than use base/env fallback.
    const blankPlanEnv = spawnSync(
      process.execPath,
      [CLI, "gradle-properties", "--plan", ""],
      {
        encoding: "utf8",
        env: { ...cleanEnv, RETE_WHITE_LABEL_PLAN: planPath },
      },
    );
    assert.notEqual(blankPlanEnv.status, 0);
    assert.match(blankPlanEnv.stderr, /blank value for --plan/);

    const valid = spawnSync(
      process.execPath,
      [
        CLI,
        "value",
        "--plan",
        planPath,
        "--base-identity",
        BASE_JSON_PATH,
        "--field",
        "applicationId",
      ],
      { encoding: "utf8", env: cleanEnv },
    );
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stdout.trim(), "com.acme.remote.android");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI entrypoint guard works when invoked through a symlink", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "white-label-symlink-"));
  try {
    const link = path.join(dir, "white-label-config-link.mjs");
    symlinkSync(CLI, link);
    const result = spawnSync(
      process.execPath,
      [link, "value", "--field", "displayName"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          RETE_WHITE_LABEL_PLAN: "",
          RETE_BUILD_IDENTITY: "",
          AIRHAND_WHITE_LABEL_PLAN: "",
          AIRHAND_BUILD_IDENTITY: "",
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "Rete");

    const planDir = tempPlanDir();
    try {
      const gradle = spawnSync(
        process.execPath,
        [link, "gradle-properties", "--plan", path.join(planDir, "plan.json")],
        { encoding: "utf8" },
      );
      assert.equal(gradle.status, 0, gradle.stderr);
      assert.match(gradle.stdout, /^displayName=Acme Remote$/m);
    } finally {
      rmSync(planDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mobile icon and logo staging requires PNG content", () => {
  const dir = tempPlanDir();
  try {
    writeFileSync(path.join(dir, "assets", "icon.png"), JPEG_SIGNATURE);
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: path.join(dir, "plan.json") }),
      /white-label icon asset must be a PNG image for mobile builds/,
    );
    writeFileSync(path.join(dir, "assets", "icon.png"), PNG_SIGNATURE);
    writeFileSync(path.join(dir, "assets", "logo.png"), JPEG_SIGNATURE);
    assert.throws(
      () => resolveWhiteLabel({ planPathRaw: path.join(dir, "plan.json") }),
      /white-label logo asset must be a PNG image for mobile builds/,
    );
    writeFileSync(path.join(dir, "assets", "logo.png"), PNG_SIGNATURE);

    // Direct staging calls validate too, before touching the asset catalog.
    const resolved = {
      ...resolveWhiteLabel({ planPathRaw: path.join(dir, "plan.json") }),
      logoPath: null,
    };
    writeFileSync(path.join(dir, "assets", "icon.png"), JPEG_SIGNATURE);
    resolved.iconPath = path.join(dir, "assets", "icon.png");
    const stageRoot = path.join(dir, "ios");
    assert.throws(
      () => xcodeArgs(resolved, { stageRoot }),
      /white-label icon asset must be a PNG image for mobile builds/,
    );
    assert.ok(!existsSync(path.join(stageRoot, "Rete", "Assets.xcassets", "WhiteLabelIcon.appiconset")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plan values reject xcodebuild variable expansion and Android resource references", () => {
  assert.throws(
    () => validatePlan({ ...PLAN, displayName: "Acme $(PRODUCT_NAME)" }),
    /displayName.*xcodebuild variable expansion/,
  );
  assert.throws(
    () => validatePlan({ ...PLAN, displayName: "Acme ${VERSION}" }),
    /displayName.*xcodebuild variable expansion/,
  );
  assert.throws(
    () => validatePlan({ ...PLAN, dataPath: "acme$(BRAND)" }),
    /dataPath.*xcodebuild variable expansion/,
  );
  assert.throws(
    () => validatePlan({ ...PLAN, displayName: "@string/app_name" }),
    /displayName.*must not start with @ or \?/,
  );
  assert.throws(
    () => validatePlan({ ...PLAN, displayName: "?attr/title" }),
    /displayName.*must not start with @ or \?/,
  );
  assert.throws(
    () =>
      gradleProperties({
        ...BASE,
        ...validatePlan(PLAN),
        displayName: "@string/app_name",
      }),
    /displayName.*must not start with @ or \?/,
  );
  assert.throws(
    () => xcodeArgs({ ...BASE, displayName: "Airhand $(PRODUCT_NAME)" }),
    /RETE_DISPLAY_NAME.*xcodebuild variable expansion/,
  );

  // Normal display names, including non-ASCII and punctuation, stay valid.
  for (const displayName of ["Acme Remote", "Acme $Remote", "아크미 리모트", "Acme & Co."]) {
    const values = validatePlan({ ...PLAN, displayName });
    assert.equal(values.displayName, displayName);
    assert.match(xcodeArgs({ ...BASE, ...values, planned: true }), /^RETE_DISPLAY_NAME=/m);
    assert.match(xcodeArgs({ ...BASE, ...values, planned: true }), /^AIRHAND_DISPLAY_NAME=/m);
    assert.match(gradleProperties({ ...BASE, ...values, planned: true }), /^displayName=/m);
  }
});

test("Android Gradle build setting resolver accepts RETE aliases first and legacy fallback", () => {
  const root = path.resolve(HERE, "..", "..");
  const gradleFile = path.join(root, "android", "app", "build.gradle.kts");
  const source = readFileSync(gradleFile, "utf8");
  const settingPairs = [
    ["keystore", "KEYSTORE"],
    ["keyAlias", "KEY_ALIAS"],
    ["keyPassword", "KEY_PASSWORD"],
    ["keystorePassword", "KEYSTORE_PASSWORD"],
    ["server", "SERVER"],
    ["serverFp", "SERVER_FP"],
    ["updateRepo", "UPDATE_REPO"],
    ["updatePublicKey", "UPDATE_PUBLIC_KEY"],
    ["abis", "ABIS"],
    ["updateProfile", "UPDATE_PROFILE"],
    ["buildIdentity", "BUILD_IDENTITY"],
    ["whiteLabelPlan", "WHITE_LABEL_PLAN"],
  ];

  // Static contract: every build/signing/update setting goes through the
  // dual-name resolver, and no legacy-only setting() call remains.
  const resolver = source.match(
    /fun setting\(name: String, envName: String\): String\? =\n(?:    .*\n)+/,
  );
  assert.ok(resolver, "build.gradle.kts setting(name, envName) resolver not found");
  assert.match(resolver[0], /findProperty\("rete\.\$name"\)/);
  assert.match(resolver[0], /System\.getenv\("RETE_\$envName"\)/);
  assert.match(resolver[0], /findProperty\("airhand\.\$name"\)/);
  assert.match(resolver[0], /System\.getenv\("AIRHAND_\$envName"\)/);
  assert.ok(
    resolver[0].indexOf('findProperty("rete.$name")') < resolver[0].indexOf('System.getenv("RETE_$envName")'),
  );
  assert.ok(
    resolver[0].indexOf('System.getenv("RETE_$envName")') < resolver[0].indexOf('findProperty("airhand.$name")'),
  );
  assert.ok(
    resolver[0].indexOf('findProperty("airhand.$name")') < resolver[0].indexOf('System.getenv("AIRHAND_$envName")'),
  );
  for (const [name, envName] of settingPairs) {
    assert.ok(
      source.includes(`setting("${name}", "${envName}")`),
      `missing setting("${name}", "${envName}")`,
    );
    assert.ok(source.includes(`setting("${name}",`), `missing setting for ${name}`);
  }
  assert.doesNotMatch(source, /setting\("airhand\./);

  // Execute the checked-in Kotlin resolver in a minimal Gradle fixture so the
  // precedence and blank-value behavior are verified against real Gradle
  // properties and process environment variables.
  const tmp = mkdtempSync(path.join(tmpdir(), "gradle-setting-alias-"));
  try {
    writeFileSync(path.join(tmp, "settings.gradle.kts"), 'rootProject.name = "setting-alias-fixture"\n');
    const pairsKotlin = settingPairs
      .map(([name, envName]) => `        "${name}" to "${envName}",`)
      .join("\n");
    writeFileSync(path.join(tmp, "build.gradle.kts"), `${resolver[0].trimEnd()}

tasks.register("resolveSettings") {
    doLast {
        val pairs = listOf(
${pairsKotlin}
        )
        for ((name, envName) in pairs) {
            println("$name=" + (setting(name, envName) ?: ""))
        }
    }
}
`);
    const gradlew = path.join(root, "android", process.platform === "win32" ? "gradlew.bat" : "gradlew");
    const cleanEnv = { ...process.env };
    for (const [name, envName] of settingPairs) {
      delete cleanEnv[`RETE_${envName}`];
      delete cleanEnv[`AIRHAND_${envName}`];
      delete cleanEnv[`ORG_GRADLE_PROJECT_rete_${name}`];
      delete cleanEnv[`ORG_GRADLE_PROJECT_airhand_${name}`];
    }
    const resolve = (props, env) => {
      const args = ["-p", tmp, "resolveSettings", "--quiet", "--console=plain"];
      for (const [key, value] of Object.entries(props)) args.push(`-P${key}=${value}`);
      const result = spawnSync(gradlew, args, {
        env: { ...cleanEnv, ...env },
        encoding: "utf8",
        timeout: 180_000,
      });
      assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
      return Object.fromEntries(
        result.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => {
          const index = line.indexOf("=");
          return [line.slice(0, index), line.slice(index + 1)];
        }),
      );
    };
    const expectAll = (actual, expectedFor) => {
      for (const [name, envName] of settingPairs) {
        assert.equal(actual[name], expectedFor(name, envName), name);
      }
    };

    const allNewProps = Object.fromEntries(settingPairs.map(([name]) => [`rete.${name}`, `prop-new-${name}`]));
    const allLegacyProps = Object.fromEntries(settingPairs.map(([name]) => [`airhand.${name}`, `prop-legacy-${name}`]));
    const allNewEnv = Object.fromEntries(settingPairs.map(([, env]) => [`RETE_${env}`, `env-new-${env}`]));
    const allLegacyEnv = Object.fromEntries(settingPairs.map(([, env]) => [`AIRHAND_${env}`, `env-legacy-${env}`]));

    // New property wins over legacy property and both environment generations.
    expectAll(
      resolve({ ...allNewProps, ...allLegacyProps }, { ...allNewEnv, ...allLegacyEnv }),
      (name) => `prop-new-${name}`,
    );
    // New environment wins over legacy property and legacy environment.
    expectAll(
      resolve(allLegacyProps, { ...allNewEnv, ...allLegacyEnv }),
      (name, env) => `env-new-${env}`,
    );
    // Legacy property remains the fallback when the new property is absent.
    expectAll(resolve(allLegacyProps, {}), (name) => `prop-legacy-${name}`);
    // Blank new property is ignored and falls back to the legacy property.
    const blankNewProps = Object.fromEntries(settingPairs.map(([name]) => [`rete.${name}`, "   "]));
    expectAll(resolve({ ...blankNewProps, ...allLegacyProps }, {}), (name) => `prop-legacy-${name}`);
    // Legacy environment remains the fallback; blank new values are ignored.
    const blankNewEnv = Object.fromEntries(
      settingPairs.map(([, env], index) => [`RETE_${env}`, index % 2 === 0 ? "" : "   "]),
    );
    expectAll(resolve({}, { ...blankNewEnv, ...allLegacyEnv }), (name, env) => `env-legacy-${env}`);
    // New environment alone resolves; unset settings stay empty.
    expectAll(resolve({}, allNewEnv), (name, env) => `env-new-${env}`);
    expectAll(resolve({}, {}), () => "");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
