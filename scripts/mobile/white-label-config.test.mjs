// Platform build-plan resolution tests (M2/M4 identifier single source).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  BASE,
  fieldValue,
  gradleProperties,
  resolvePlanPath,
  resolveWhiteLabel,
  validatePlan,
  xcodeArgs,
} from "./white-label-config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "white-label-config.mjs");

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
  writeFileSync(path.join(assets, "icon.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(path.join(assets, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5]));
  writeFileSync(path.join(dir, "plan.json"), JSON.stringify(PLAN));
  return dir;
}

test("base resolution keeps the existing airhand defaults", () => {
  const base = resolveWhiteLabel({ planPathRaw: "" });
  assert.equal(base.planned, false);
  assert.equal(base.displayName, "Airhand");
  assert.equal(base.applicationId, "app.airhand.android");
  assert.equal(base.bundleId, "app.airhand.client");
  assert.equal(base.dataPath, "airhand");
  assert.equal(base.serviceIdentifier, "Airhand");
  assert.equal(base.virtualDeviceIdentifier, "airhand-virtual-display");
  assert.equal(base.defaultServer, "127.0.0.1:4433");
  assert.equal(base.updateChannel, "");
  assert.equal(base.iconPath, null);

  const gradle = gradleProperties(base);
  assert.match(gradle, /^planned=false$/m);
  assert.match(gradle, /^displayName=Airhand$/m);
  assert.match(gradle, /^applicationId=app\.airhand\.android$/m);
  assert.match(gradle, /^defaultServer=127\.0\.0\.1:4433$/m);
  assert.match(gradle, /^manifestIcon=@mipmap\/ic_launcher$/m);

  const xcode = xcodeArgs(base);
  assert.match(xcode, /^AIRHAND_BUNDLE_ID=app\.airhand\.ios$/m);
  assert.match(xcode, /^AIRHAND_DISPLAY_NAME=Airhand$/m);
  assert.match(xcode, /^AIRHAND_LOGO_NAME=Logo$/m);
  assert.match(xcode, /^ASSETCATALOG_COMPILER_APPICON_NAME=AppIcon$/m);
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
    assert.match(xcode, /^AIRHAND_BUNDLE_ID=com\.acme\.remote$/m);
    assert.match(xcode, /^AIRHAND_DISPLAY_NAME=Acme Remote$/m);
    assert.match(xcode, /^AIRHAND_DATA_PATH=acme_remote$/m);
    assert.match(xcode, /^AIRHAND_BRAND_ID=acme$/m);
    assert.match(xcode, /^AIRHAND_UPDATE_CHANNEL=stable-acme-full$/m);
    assert.match(xcode, /^AIRHAND_UPDATE_SIGNING_KEY_ID=1234567890abcdef1234567890abcdef$/m);
    assert.match(xcode, /^AIRHAND_LOGO_NAME=Logo$/m);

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
    assert.match(xcode, /^AIRHAND_LOGO_NAME=WhiteLabelLogo$/m);
    assert.match(xcode, /^ASSETCATALOG_COMPILER_APPICON_NAME=WhiteLabelIcon$/m);

    const iconDir = path.join(stageRoot, "Airhand/Assets.xcassets/WhiteLabelIcon.appiconset");
    assert.ok(existsSync(path.join(iconDir, "icon-1024.png")));
    const iconContents = JSON.parse(readFileSync(path.join(iconDir, "Contents.json"), "utf8"));
    assert.equal(iconContents.images[0].filename, "icon-1024.png");
    assert.equal(iconContents.images[0].size, "1024x1024");

    const logoDir = path.join(stageRoot, "Airhand/Assets.xcassets/WhiteLabelLogo.imageset");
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
      { encoding: "utf8", env: { ...process.env, AIRHAND_WHITE_LABEL_PLAN: "" } },
    );
    assert.equal(baseResult.status, 0, baseResult.stderr);
    assert.match(baseResult.stdout, /^displayName=Airhand$/m);
    assert.equal(BASE.iosBundleId, "app.airhand.ios");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
