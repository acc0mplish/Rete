import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  IOS_EXPORT_METHODS,
  resolveExportMethod,
  validateIosCredentials,
  validateMacosCredentials,
} from "./check-release-credentials.mjs";

const macosBase = {
  RETE_MACOS_SIGNING_IDENTITY: "Developer ID Application: Rete Example (TEAM123456)",
  RETE_MACOS_CERTIFICATE_BASE64: "base64data",
  RETE_MACOS_CERTIFICATE_PASSWORD: "p12-password",
  RETE_NOTARY_KEY_P8_BASE64: "keydata",
  RETE_NOTARY_KEY_ID: "KEYID12345",
  RETE_NOTARY_ISSUER_ID: "11111111-2222-3333-4444-555555555555",
};

const iosBase = {
  RETE_IOS_TEAM_ID: "TEAM123456",
  RETE_IOS_SIGNING_IDENTITY: "Apple Distribution: Rete Example (TEAM123456)",
  RETE_IOS_SIGNING_CERTIFICATE_BASE64: "base64data",
  RETE_IOS_SIGNING_CERTIFICATE_PASSWORD: "p12-password",
  RETE_IOS_PROVISIONING_PROFILE_APP_BASE64: "app-profile",
  RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64: "broadcast-profile",
  RETE_IOS_EXPORT_METHOD: "app-store-connect",
};

test("macOS credentials pass with API key or Apple ID notary modes", () => {
  assert.deepEqual(validateMacosCredentials(macosBase), []);
  assert.deepEqual(
    validateMacosCredentials({
      ...macosBase,
      RETE_NOTARY_KEY_P8_BASE64: "",
      RETE_NOTARY_KEY_ID: "",
      RETE_NOTARY_ISSUER_ID: "",
      RETE_NOTARY_APPLE_ID: "release@example.com",
      RETE_NOTARY_PASSWORD: "app-specific-password",
      RETE_NOTARY_TEAM_ID: "TEAM123456",
    }),
    [],
  );
  assert.deepEqual(
    validateMacosCredentials({
      ...macosBase,
      RETE_NOTARY_KEY_P8_BASE64: "",
      RETE_NOTARY_KEY_ID: "",
      RETE_NOTARY_ISSUER_ID: "",
      RETE_NOTARY_KEYCHAIN_PROFILE: "rete-notary",
    }),
    [],
  );
});

test("macOS credentials fail closed on missing or ad-hoc signing identity", () => {
  const missing = validateMacosCredentials({});
  assert.ok(missing.some((line) => line.includes("RETE_MACOS_SIGNING_IDENTITY is required")));
  assert.ok(missing.some((line) => line.includes("RETE_MACOS_CERTIFICATE_BASE64 is required")));
  assert.ok(missing.some((line) => line.includes("Notary credentials are missing")));

  const adhoc = validateMacosCredentials({ ...macosBase, RETE_MACOS_SIGNING_IDENTITY: "-" });
  assert.ok(adhoc.some((line) => line.includes("must not be the ad-hoc identity")));
  const wrongKind = validateMacosCredentials({
    ...macosBase,
    RETE_MACOS_SIGNING_IDENTITY: "Apple Development: Rete Example (TEAM123456)",
  });
  assert.ok(wrongKind.some((line) => line.includes("Developer ID Application")));
});

test("macOS notary credentials reject partial or ambiguous configurations", () => {
  const partialApi = validateMacosCredentials({ ...macosBase, RETE_NOTARY_ISSUER_ID: "" });
  assert.ok(partialApi.some((line) => line.includes("Incomplete App Store Connect API key")));
  assert.ok(partialApi.some((line) => line.includes("Notary credentials are missing")));

  const partialApple = validateMacosCredentials({
    ...macosBase,
    RETE_NOTARY_KEY_P8_BASE64: "",
    RETE_NOTARY_KEY_ID: "",
    RETE_NOTARY_ISSUER_ID: "",
    RETE_NOTARY_APPLE_ID: "release@example.com",
  });
  assert.ok(partialApple.some((line) => line.includes("Incomplete Apple ID")));

  const ambiguous = validateMacosCredentials({
    ...macosBase,
    RETE_NOTARY_KEYCHAIN_PROFILE: "rete-notary",
  });
  assert.ok(ambiguous.some((line) => line.includes("not both")));
});

test("iOS credentials pass for the export method matching the certificate", () => {
  assert.deepEqual(validateIosCredentials(iosBase), []);
  assert.deepEqual(
    validateIosCredentials({
      ...iosBase,
      RETE_IOS_EXPORT_METHOD: "development",
      RETE_IOS_SIGNING_IDENTITY: "Apple Development: Rete Example (TEAM123456)",
    }),
    [],
  );
  for (const method of ["ad-hoc", "enterprise"]) {
    assert.deepEqual(validateIosCredentials({ ...iosBase, RETE_IOS_EXPORT_METHOD: method }), []);
  }
});

test("iOS credentials default export method to development and fail closed", () => {
  const defaulted = validateIosCredentials({
    ...iosBase,
    RETE_IOS_EXPORT_METHOD: "",
    RETE_IOS_SIGNING_IDENTITY: "Apple Development: Rete Example (TEAM123456)",
  });
  assert.deepEqual(defaulted, []);
  assert.equal(resolveExportMethod({}), "development");
  assert.equal(resolveExportMethod({ RETE_IOS_EXPORT_METHOD: "ad-hoc" }), "ad-hoc");

  const missing = validateIosCredentials({});
  for (const name of [
    "RETE_IOS_TEAM_ID",
    "RETE_IOS_SIGNING_IDENTITY",
    "RETE_IOS_SIGNING_CERTIFICATE_BASE64",
    "RETE_IOS_SIGNING_CERTIFICATE_PASSWORD",
    "RETE_IOS_PROVISIONING_PROFILE_APP_BASE64",
    "RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64",
  ]) {
    assert.ok(missing.some((line) => line.includes(`${name} is required`)), name);
  }
});

test("iOS credentials reject invalid export methods and mismatched certificates", () => {
  const badMethod = validateIosCredentials({ ...iosBase, RETE_IOS_EXPORT_METHOD: "app-store" });
  assert.ok(badMethod.some((line) => line.includes("RETE_IOS_EXPORT_METHOD must be one of")));
  assert.ok(IOS_EXPORT_METHODS.includes("app-store-connect"));

  const devWithDistribution = validateIosCredentials({
    ...iosBase,
    RETE_IOS_EXPORT_METHOD: "development",
  });
  assert.ok(devWithDistribution.some((line) => line.includes("Apple Development certificate")));

  const storeWithDevelopment = validateIosCredentials({
    ...iosBase,
    RETE_IOS_EXPORT_METHOD: "app-store-connect",
    RETE_IOS_SIGNING_IDENTITY: "Apple Development: Rete Example (TEAM123456)",
  });
  assert.ok(storeWithDevelopment.some((line) => line.includes("Apple Distribution certificate")));

  const adhoc = validateIosCredentials({ ...iosBase, RETE_IOS_SIGNING_IDENTITY: "-" });
  assert.ok(adhoc.some((line) => line.includes("ad-hoc identity")));
});

test("CLI exits non-zero and fails closed when credentials are missing", async () => {
  const { spawnSync } = await import("node:child_process");
  const script = fileURLToPath(new URL("./check-release-credentials.mjs", import.meta.url));
  const env = { PATH: process.env.PATH ?? "" };
  const failed = spawnSync(process.execPath, [script, "macos"], { env, encoding: "utf8" });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /refusing to build an unsigned artifact/);

  const ok = spawnSync(process.execPath, [script, "ios"], {
    env: { PATH: process.env.PATH ?? "", ...iosBase },
    encoding: "utf8",
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /OK: iOS signing credentials present/);

  const usage = spawnSync(process.execPath, [script], { env, encoding: "utf8" });
  assert.equal(usage.status, 2);
});

test("the checked-in release workflow documents and passes the signing secrets", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/release.yml", import.meta.url), "utf8");
  for (const name of [
    "RETE_MACOS_SIGNING_IDENTITY",
    "RETE_MACOS_CERTIFICATE_BASE64",
    "RETE_MACOS_CERTIFICATE_PASSWORD",
    "RETE_NOTARY_KEY_P8_BASE64",
    "RETE_NOTARY_KEY_ID",
    "RETE_NOTARY_ISSUER_ID",
    "RETE_NOTARY_APPLE_ID",
    "RETE_NOTARY_PASSWORD",
    "RETE_NOTARY_TEAM_ID",
    "RETE_IOS_TEAM_ID",
    "RETE_IOS_SIGNING_IDENTITY",
    "RETE_IOS_SIGNING_CERTIFICATE_BASE64",
    "RETE_IOS_SIGNING_CERTIFICATE_PASSWORD",
    "RETE_IOS_PROVISIONING_PROFILE_APP_BASE64",
    "RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64",
    "RETE_IOS_EXPORT_METHOD",
  ]) {
    assert.ok(workflow.includes(`secrets.${name}`), name);
  }
  assert.ok(workflow.includes("node scripts/signing/check-release-credentials.mjs macos"));
  assert.ok(workflow.includes("node scripts/signing/check-release-credentials.mjs ios"));
  assert.ok(workflow.includes("scripts/signing/macos-sign-notarize.sh"));
  assert.ok(workflow.includes("RETE_IOS_REQUIRE_SIGNING: \"1\""));
  assert.ok(workflow.includes("ios.ipa"));
  assert.ok(!workflow.includes("ios-unsigned.ipa"));
  assert.ok(!/\|\|\s*secrets\./.test(workflow));
});
