// White-label build-time loading helpers and frontend branding.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyWhiteLabelEnv,
  buildBrandingForVite,
  buildProfileFromArgs,
  generateWhiteLabel,
  profileInfoPlistConfigs,
  tauriArgs,
  WHITE_LABEL_ASSETS_ENV,
  WHITE_LABEL_CONFIG_ENV,
  WHITE_LABEL_PLAN_ENV,
} from "../scripts/white-label.mjs";
import { brandDisplayName, branding, brandIconSrc, brandThemeCssVars } from "../src/lib/branding.ts";
import { appInfoView, FALLBACK_PRODUCT_NAME } from "../src/lib/app-info.ts";

const plan = {
  brandId: "acme",
  profile: "full",
  displayName: "Acme Remote",
  iconAsset: "assets/brand/acme-icon.png",
  logoAsset: "assets/brand/acme-logo.png",
  theme: {
    light: {
      accent: "#3366ff",
      background: "#ffffff",
      foreground: "#111111",
      surface: "#f5f5f5",
      onAccent: "#ffffff",
      danger: "#cc0000",
    },
    dark: {
      accent: "#88aaff",
      background: "#101418",
      foreground: "#f0f0f0",
      surface: "#1c2228",
      onAccent: "#101418",
      danger: "#ff5555",
    },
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
  tauriConfig: { productName: "Acme Remote", identifier: "com.acme.remote" },
  assets: { iconFile: "icon.png", logoFile: "logo.png" },
};

test("base build has no injected branding and keeps existing defaults", () => {
  assert.equal(branding(), null);
  assert.equal(brandDisplayName(FALLBACK_PRODUCT_NAME), "Airhand");
  assert.equal(brandIconSrc("/icon.svg"), "/icon.svg");
  assert.deepEqual(tauriArgs(["build"], null), ["build"]);
  assert.equal(WHITE_LABEL_CONFIG_ENV, "AIRHAND_WHITE_LABEL_CONFIG");
});

test("injected branding drives fallback display name, icon and theme variables", () => {
  const injected = {
    brandId: "acme",
    profile: "full",
    displayName: "Acme Remote",
    iconAsset: "assets/brand/acme-icon.png",
    logoAsset: null,
    iconSrc: "data:image/png;base64,AA==",
    logoSrc: null,
    theme: plan.theme,
    bundleId: "com.acme.remote",
    applicationId: "com.acme.remote.android",
    dataPath: "acme_remote",
    serviceIdentifier: "Acme_Remote_Service",
    virtualDeviceIdentifier: "acme_remote_display",
    defaultServer: "relay.acme.example:4433",
    updateChannel: "stable-acme-full",
    updateAssetName: plan.updateAssetName,
    updateSigningKeyId: plan.updateSigningKeyId,
  };
  globalThis.__AIRHAND_BRANDING__ = injected;
  try {
    assert.equal(branding()?.displayName, "Acme Remote");
    assert.equal(brandDisplayName("Airhand"), "Acme Remote");
    assert.equal(brandIconSrc("/icon.svg"), "data:image/png;base64,AA==");
    const light = brandThemeCssVars(plan.theme, "light");
    assert.equal(light["--primary"], "#3366ff");
    assert.equal(light["--bg"], "#ffffff");
    assert.equal(light["--text"], "#111111");
    assert.equal(light["--bad"], "#cc0000");
    const dark = brandThemeCssVars(plan.theme, "dark");
    assert.equal(dark["--primary"], "#88aaff");
    assert.equal(dark["--surface"], "#1c2228");
    assert.equal(dark["--on-primary"], "#101418");
    // Before runtime AppInfo arrives, the fallback already uses the brand name.
    assert.equal(appInfoView(null).productName, "Acme Remote");
  } finally {
    delete globalThis.__AIRHAND_BRANDING__;
  }
  assert.equal(brandDisplayName("Airhand"), "Airhand");
});

test("white-label env sets plan paths and binds the build profile", () => {
  const paths = {
    planPath: "/tmp/plan.json",
    tauriPath: "/tmp/tauri.conf.json",
    assetsDir: "/tmp/assets",
    configPath: "/repo/white-label.json",
    buildRoot: "/repo",
  };
  const env = applyWhiteLabelEnv({ AIRHAND_FEATURES: "x" }, plan, paths);
  assert.equal(env[WHITE_LABEL_CONFIG_ENV], "/repo/white-label.json");
  assert.equal(env[WHITE_LABEL_PLAN_ENV], "/tmp/plan.json");
  assert.equal(env[WHITE_LABEL_ASSETS_ENV], "/tmp/assets");
  assert.equal(env.AIRHAND_PROFILE, "full");
  assert.equal(env.AIRHAND_BUILD_PROFILE, "full");
  assert.equal(env.AIRHAND_FEATURES, "x");
  assert.throws(() => applyWhiteLabelEnv({ AIRHAND_PROFILE: "controller" }, plan, paths), /conflicts/);
});

test("tauri override is forwarded only to build and dev", () => {
  const override = "/tmp/tauri.conf.json";
  assert.deepEqual(tauriArgs(["build", "--debug"], override), [
    "build",
    "--config",
    override,
    "--debug",
  ]);
  assert.deepEqual(tauriArgs(["dev", "--no-watch"], override), [
    "dev",
    "--config",
    override,
    "--no-watch",
  ]);
  assert.deepEqual(tauriArgs(["dev"], override), ["dev", "--config", override]);
  // Other subcommands read the matching base fallback in src-tauri/tauri.conf.json
  // and must not receive a --config flag they may not accept.
  assert.deepEqual(tauriArgs(["info"], override), ["info"]);
  assert.deepEqual(tauriArgs(["build"], null), ["build"]);
});

test("profile builds forward the matching macOS Info.plist override", () => {
  assert.equal(buildProfileFromArgs(["build", "--features", "profile-controller"], {}), "controller");
  assert.equal(buildProfileFromArgs(["build", "--features=profile-full,profile-agent"], {}), "agent");
  assert.equal(buildProfileFromArgs(["build"], { AIRHAND_PROFILE: "controller" }), "controller");
  assert.equal(buildProfileFromArgs(["build"], {}), "full");

  const dir = mkdtempSync(path.join(tmpdir(), "rete-profile-plist-"));
  try {
    mkdirSync(path.join(dir, "src-tauri"));
    writeFileSync(path.join(dir, "src-tauri", "Info.controller.plist"), "<plist/>");
    writeFileSync(path.join(dir, "src-tauri", "Info.agent.plist"), "<plist/>");
    const controller = profileInfoPlistConfigs(dir, "controller");
    assert.equal(controller.length, 1);
    assert.deepEqual(JSON.parse(controller[0]), {
      bundle: { macOS: { infoPlist: "Info.controller.plist" } },
    });
    assert.deepEqual(profileInfoPlistConfigs(dir, "agent").map((value) => JSON.parse(value)), [
      { bundle: { macOS: { infoPlist: "Info.agent.plist" } } },
    ]);
    assert.deepEqual(profileInfoPlistConfigs(dir, "full"), []);
    assert.deepEqual(tauriArgs(["build"], "/tmp/identity.json", controller), [
      "build",
      "--config",
      "/tmp/identity.json",
      "--config",
      controller[0],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vite branding embeds local asset data URLs and identifiers", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rete-white-label-"));
  try {
    const assets = path.join(dir, "assets");
    mkdirSync(assets);
    writeFileSync(path.join(assets, "icon.png"), Buffer.from([1, 2, 3]));
    writeFileSync(path.join(assets, "logo.png"), Buffer.from([4, 5]));
    const branding = buildBrandingForVite(plan, assets);
    assert.equal(branding.brandId, "acme");
    assert.equal(branding.displayName, "Acme Remote");
    assert.equal(branding.iconSrc, `data:image/png;base64,${Buffer.from([1, 2, 3]).toString("base64")}`);
    assert.equal(branding.logoSrc, `data:image/png;base64,${Buffer.from([4, 5]).toString("base64")}`);
    assert.equal(branding.defaultServer, "relay.acme.example:4433");
    assert.equal(branding.updateChannel, "stable-acme-full");
    assert.equal(branding.bundleId, "com.acme.remote");
    assert.equal(branding.theme.dark.onAccent, "#101418");
    assert.equal(branding.updateAssetName, plan.updateAssetName);
    assert.throws(() => buildBrandingForVite(plan, path.join(dir, "missing")), /missing emitted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("generateWhiteLabel invokes the Rust loader and reads the emitted plan", () => {
  const clientDir = mkdtempSync(path.join(tmpdir(), "rete-client-"));
  const repo = path.join(clientDir, "..");
  try {
    const configPath = path.join(clientDir, "white-label.json");
    writeFileSync(configPath, "{}");
    let command;
    let args;
    const fakeRun = (cmd, cmdArgs) => {
      command = cmd;
      args = cmdArgs;
      const flag = (name) => cmdArgs[cmdArgs.indexOf(name) + 1];
      const planOut = flag("--plan-out");
      mkdirSync(path.dirname(planOut), { recursive: true });
      writeFileSync(planOut, JSON.stringify(plan));
      writeFileSync(flag("--tauri-out"), JSON.stringify(plan.tauriConfig));
      mkdirSync(flag("--assets-out"), { recursive: true });
      return { status: 0 };
    };
    const loaded = generateWhiteLabel({
      clientDir,
      configPathRaw: configPath,
      run: fakeRun,
    });
    assert.equal(command, "cargo");
    assert.ok(args.includes("airhand-white-label-build"));
    assert.equal(args[args.indexOf("--config") + 1], configPath);
    assert.equal(loaded.plan.brandId, "acme");
    assert.equal(loaded.paths.tauriPath, path.join(clientDir, "src-tauri/gen/white-label/tauri.conf.json"));
    assert.equal(repo, path.resolve(clientDir, ".."));
    assert.throws(
      () =>
        generateWhiteLabel({
          clientDir,
          configPathRaw: configPath,
          run: () => ({ status: 1 }),
        }),
      /validation failed/,
    );
  } finally {
    rmSync(clientDir, { recursive: true, force: true });
  }
});
