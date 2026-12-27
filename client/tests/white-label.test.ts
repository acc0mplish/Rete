// White-label build-time loading helpers and frontend branding.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyWhiteLabelEnv,
  buildBrandingForVite,
  buildProfileFromArgs,
  cargoFeatureOptions,
  ensureProfileFeature,
  generateWhiteLabel,
  profileInfoPlistConfig,
  profileInfoPlistConfigs,
  quoteWindowsShellArg,
  readBuildEnv,
  resolveBuildProfile,
  shellArgsForPlatform,
  tauriArgs,
  WHITE_LABEL_ASSETS_ENV,
  WHITE_LABEL_CONFIG_ENV,
  WHITE_LABEL_PLAN_ENV,
} from "../scripts/white-label.mjs";
import {
  BRAND_THEME_CSS_PROPS,
  applyBrandThemePalette,
  brandDisplayName,
  branding,
  brandIconSrc,
  brandThemeCssVars,
  resolveBrandThemePalette,
} from "../src/lib/branding.ts";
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
  assert.equal(brandDisplayName(FALLBACK_PRODUCT_NAME), "Rete");
  assert.equal(brandIconSrc("/icon.svg"), "/icon.svg");
  assert.deepEqual(tauriArgs(["build"], null), ["build"]);
  assert.equal(WHITE_LABEL_CONFIG_ENV, "RETE_WHITE_LABEL_CONFIG");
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
  globalThis.__RETE_BRANDING__ = injected;
  try {
    assert.equal(branding()?.displayName, "Acme Remote");
    assert.equal(brandDisplayName("Rete"), "Acme Remote");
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
    delete globalThis.__RETE_BRANDING__;
  }
  assert.equal(brandDisplayName("Rete"), "Rete");
});

test("white-label env sets plan paths and binds the build profile", () => {
  const paths = {
    planPath: "/tmp/plan.json",
    tauriPath: "/tmp/tauri.conf.json",
    assetsDir: "/tmp/assets",
    configPath: "/repo/white-label.json",
    buildRoot: "/repo",
  };
  const env = applyWhiteLabelEnv({ RETE_FEATURES: "x" }, plan, paths);
  assert.equal(env[WHITE_LABEL_CONFIG_ENV], "/repo/white-label.json");
  assert.equal(env[WHITE_LABEL_PLAN_ENV], "/tmp/plan.json");
  assert.equal(env[WHITE_LABEL_ASSETS_ENV], "/tmp/assets");
  assert.equal(env.RETE_PROFILE, "full");
  assert.equal(env.RETE_BUILD_PROFILE, "full");
  assert.equal(env.RETE_FEATURES, "x");
  assert.throws(() => applyWhiteLabelEnv({ RETE_PROFILE: "controller" }, plan, paths), /conflicts/);
  const agentPlan = { ...plan, profile: "agent" };
  const agentEnv = applyWhiteLabelEnv({}, agentPlan, paths);
  assert.equal(agentEnv.RETE_PROFILE, "agent");
  assert.equal(agentEnv.RETE_BUILD_PROFILE, "agent");
  assert.throws(
    () => applyWhiteLabelEnv({ RETE_PROFILE: "agent", RETE_BUILD_PROFILE: "controller" }, agentPlan, paths),
    /conflicts/,
  );
});

test("build env reads RETE_* variables only", () => {
  // unset
  assert.equal(readBuildEnv({}, "PROFILE"), undefined);
  assert.equal(WHITE_LABEL_CONFIG_ENV, "RETE_WHITE_LABEL_CONFIG");
  // set
  assert.equal(readBuildEnv({ RETE_PROFILE: "agent" }, "PROFILE"), "agent");
  assert.equal(readBuildEnv({ RETE_WHITE_LABEL_CONFIG: "/new.json" }, "WHITE_LABEL_CONFIG"), "/new.json");
  // whitespace/empty is unset
  assert.equal(readBuildEnv({ RETE_PROFILE: "   " }, "PROFILE"), undefined);
  // profile env resolves through resolveBuildProfile
  assert.deepEqual(resolveBuildProfile({ args: ["build"], env: { RETE_PROFILE: "agent" } }), {
    profile: "agent",
  });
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

test("white-label plan profile wins and conflicts reject mixed builds", () => {
  assert.deepEqual(resolveBuildProfile({ args: ["build"], env: {}, planProfile: "agent" }), {
    profile: "agent",
  });
  assert.deepEqual(
    resolveBuildProfile({ args: ["build", "--features", "profile-agent"], env: { RETE_PROFILE: "agent" }, planProfile: "agent" }),
    { profile: "agent" },
  );
  assert.throws(
    () => resolveBuildProfile({ args: ["build"], env: { RETE_PROFILE: "controller" }, planProfile: "agent" }),
    /conflicts/,
  );
  assert.throws(
    () => resolveBuildProfile({ args: ["build", "--features", "profile-full"], env: {}, planProfile: "agent" }),
    /conflicts/,
  );
  assert.throws(
    () => resolveBuildProfile({ args: ["build", "-f", "profile-controller"], env: {}, planProfile: "full" }),
    /conflicts/,
  );
  assert.equal(buildProfileFromArgs(["build"], {}), "full");
});

test("Cargo feature parsing accepts -f, --features, equals and attached forms", () => {
  assert.equal(buildProfileFromArgs(["build", "-f", "profile-agent"], {}), "agent");
  assert.equal(buildProfileFromArgs(["build", "-f=profile-controller"], {}), "controller");
  assert.equal(buildProfileFromArgs(["build", "-fprofile-agent"], {}), "agent");
  assert.equal(buildProfileFromArgs(["build", "--features", "profile-controller"], {}), "controller");
  assert.equal(buildProfileFromArgs(["build", "--features=profile-full"], {}), "full");
  assert.equal(
    buildProfileFromArgs(["build", "-f", "test-no-terminal", "-f", "profile-agent"], {}),
    "agent",
  );
  assert.deepEqual(
    cargoFeatureOptions(["build", "-f", "a,b", "--features=c", "-fd"]).features,
    ["a", "b", "c", "d"],
  );
  assert.equal(buildProfileFromArgs(["build"], { RETE_PROFILE: "controller" }), "controller");
  assert.throws(
    () => buildProfileFromArgs(["build", "--features=profile-full,profile-agent"], {}),
    /conflicting Cargo profile features/,
  );
  assert.throws(
    () => buildProfileFromArgs(["build", "-f", "profile-controller"], { RETE_PROFILE: "agent" }),
    /conflicts/,
  );
  assert.throws(
    () => buildProfileFromArgs(["build"], { RETE_PROFILE: "full", RETE_BUILD_PROFILE: "agent" }),
    /conflicts/,
  );
  assert.throws(() => buildProfileFromArgs(["build"], { RETE_PROFILE: "bogus" }), /unknown build profile/);
});

test("profile features are activated consistently for the resolved profile", () => {
  assert.deepEqual(ensureProfileFeature(["build"], "agent"), [
    "build",
    "--features",
    "profile-agent",
  ]);
  assert.deepEqual(ensureProfileFeature(["build", "-f", "test-no-terminal"], "controller"), [
    "build",
    "-f",
    "test-no-terminal,profile-controller",
  ]);
  assert.deepEqual(ensureProfileFeature(["build", "--features=test-no-terminal"], "agent"), [
    "build",
    "--features=test-no-terminal,profile-agent",
  ]);
  assert.deepEqual(ensureProfileFeature(["build", "-f=test-no-terminal"], "agent"), [
    "build",
    "-f=test-no-terminal,profile-agent",
  ]);
  assert.deepEqual(ensureProfileFeature(["build", "-ftest-no-terminal"], "agent"), [
    "build",
    "-ftest-no-terminal,profile-agent",
  ]);
  assert.deepEqual(ensureProfileFeature(["build", "-f", "profile-controller"], "controller"), [
    "build",
    "-f",
    "profile-controller",
  ]);
  assert.deepEqual(ensureProfileFeature(["build"], "full"), ["build"]);
  assert.deepEqual(ensureProfileFeature(["build", "--no-default-features"], "full"), [
    "build",
    "--features",
    "profile-full",
    "--no-default-features",
  ]);
});

test("profile plist configs are written files and gated to macOS build/dev", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rete-profile-plist-"));
  try {
    mkdirSync(path.join(dir, "src-tauri"));
    writeFileSync(path.join(dir, "src-tauri", "Info.controller.plist"), "<plist/>");
    writeFileSync(path.join(dir, "src-tauri", "Info.agent.plist"), "<plist/>");
    const mac = { platform: "darwin", env: {}, args: ["build"] };
    const controller = profileInfoPlistConfigs(dir, "controller", mac);
    assert.equal(controller.length, 1);
    assert.equal(
      controller[0],
      path.join(dir, "src-tauri", "gen", "profile", "Info.controller.json"),
    );
    assert.deepEqual(JSON.parse(readFileSync(controller[0], "utf8")), {
      bundle: { macOS: { infoPlist: "Info.controller.plist" } },
    });
    assert.equal(controller[0].startsWith("{"), false);
    const agent = profileInfoPlistConfigs(dir, "agent", { platform: "darwin", env: {}, args: ["dev"] });
    assert.deepEqual(JSON.parse(readFileSync(agent[0], "utf8")), {
      bundle: { macOS: { infoPlist: "Info.agent.plist" } },
    });
    assert.deepEqual(profileInfoPlistConfigs(dir, "full", mac), []);
    assert.deepEqual(profileInfoPlistConfigs(dir, "info", { ...mac, args: ["info"] }), []);
    assert.deepEqual(profileInfoPlistConfigs(dir, "controller", { platform: "win32", env: {}, args: ["build"] }), []);
    assert.deepEqual(
      profileInfoPlistConfigs(dir, "controller", { platform: "linux", env: {}, args: ["build"] }),
      [],
    );
    const cross = profileInfoPlistConfigs(dir, "controller", {
      platform: "linux",
      env: {},
      args: ["build", "--target", "aarch64-apple-darwin"],
    });
    assert.equal(cross.length, 1);
    const envMac = profileInfoPlistConfigs(dir, "controller", {
      platform: "win32",
      env: { TAURI_ENV_PLATFORM: "macos" },
      args: ["build"],
    });
    assert.equal(envMac.length, 1);
    const unknown = profileInfoPlistConfigs(dir, "controller", { platform: "win32", env: {}, args: ["info"] });
    assert.deepEqual(unknown, []);
    assert.deepEqual(tauriArgs(["build"], "/tmp/identity.json", controller), [
      "build",
      "--config",
      "/tmp/identity.json",
      "--config",
      controller[0],
    ]);
    assert.equal(profileInfoPlistConfig(dir, "controller", { platform: "win32", env: {}, args: ["info"] }), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing profile plist fails only for relevant macOS builds", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rete-profile-missing-"));
  try {
    mkdirSync(path.join(dir, "src-tauri"));
    assert.deepEqual(profileInfoPlistConfigs(dir, "controller", { platform: "win32", env: {}, args: ["build"] }), []);
    assert.throws(
      () => profileInfoPlistConfigs(dir, "controller", { platform: "darwin", env: {}, args: ["build"] }),
      /missing macOS profile Info.plist/,
    );
    assert.equal(existsSync(path.join(dir, "src-tauri", "Info.plist")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows-safe args avoid inline JSON and quote shell paths", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rete-profile-win-"));
  try {
    mkdirSync(path.join(dir, "src-tauri"));
    writeFileSync(path.join(dir, "src-tauri", "Info.controller.plist"), "<plist/>");
    const buildArgs = ensureProfileFeature(["build"], "controller");
    const plistConfigs = profileInfoPlistConfigs(dir, "controller", {
      platform: "win32",
      env: {},
      args: buildArgs,
    });
    assert.deepEqual(plistConfigs, []);
    const windowsArgs = tauriArgs(buildArgs, "C:\\work dir\\gen\\tauri.conf.json", plistConfigs);
    assert.deepEqual(windowsArgs, [
      "build",
      "--config",
      "C:\\work dir\\gen\\tauri.conf.json",
      "--features",
      "profile-controller",
    ]);
    assert.equal(windowsArgs.some((arg) => arg.trim().startsWith("{")), false);
    assert.deepEqual(shellArgsForPlatform(windowsArgs, "win32"), [
      "build",
      "--config",
      '"C:\\work dir\\gen\\tauri.conf.json"',
      "--features",
      "profile-controller",
    ]);
    assert.deepEqual(shellArgsForPlatform(["--config", "C:\\work dir\\x.json"], "darwin"), [
      "--config",
      "C:\\work dir\\x.json",
    ]);
    assert.equal(quoteWindowsShellArg("plain"), "plain");
    assert.equal(quoteWindowsShellArg(""), '""');
    assert.equal(quoteWindowsShellArg('a"b'), '"a\\"b"');
    const macArgs = tauriArgs(
      ensureProfileFeature(["build"], "controller"),
      "/tmp/identity.json",
      profileInfoPlistConfigs(dir, "controller", { platform: "darwin", env: {}, args: ["build"] }),
    );
    assert.equal(macArgs.some((arg) => arg.trim().startsWith("{")), false);
    assert.ok(macArgs.includes(path.join(dir, "src-tauri", "gen", "profile", "Info.controller.json")));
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
    assert.ok(args.includes("rete-white-label-build"));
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

test("brand palette policy applies white-label build licence regardless of token state", () => {
  const injected = {
    brandId: "acme",
    profile: "full",
    displayName: "Acme Remote",
    iconAsset: "assets/brand/acme-icon.png",
    logoAsset: null,
    iconSrc: null,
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
  for (const entitlementState of ["valid", "absent", "expired"] as const) {
    const resolved = resolveBrandThemePalette({
      injected,
      appBrandTheme: null,
      entitlementState,
    });
    assert.equal(resolved?.source, "white-label");
    assert.equal(resolved?.theme.dark.accent, "#88aaff");
  }
});

test("base build palette applies only while the product token is valid", () => {
  assert.equal(
    resolveBrandThemePalette({ injected: null, appBrandTheme: null, entitlementState: "valid" }),
    null,
  );
  assert.equal(
    resolveBrandThemePalette({ injected: null, appBrandTheme: plan.theme, entitlementState: "valid" })?.source,
    "entitlement",
  );
  for (const entitlementState of ["absent", "expired"] as const) {
    assert.equal(
      resolveBrandThemePalette({ injected: null, appBrandTheme: plan.theme, entitlementState }),
      null,
    );
  }
});

test("applying and clearing the brand palette sets and removes every brand CSS variable", () => {
  const properties = new Map<string, string>();
  const target = {
    style: {
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
      removeProperty(name: string) {
        properties.delete(name);
      },
    },
  };
  applyBrandThemePalette(target, plan.theme, "dark");
  assert.equal(properties.get("--primary"), "#88aaff");
  assert.equal(properties.get("--bg"), "#101418");
  for (const name of BRAND_THEME_CSS_PROPS) assert.ok(properties.has(name), name);
  applyBrandThemePalette(target, null, "dark");
  assert.equal(properties.size, 0);
});
