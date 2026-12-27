#!/usr/bin/env node
// Release signing/notarization credential preflight (M2-10).
//
// The release workflow runs this before building macOS or iOS packages. A
// missing or partial signing configuration fails the job instead of silently
// publishing an ad-hoc/unsigned artifact. Values come from environment
// variables (CI secrets); no key material lives in this file.

import { pathToFileURL } from "node:url";

export const IOS_EXPORT_METHODS = Object.freeze([
  "development",
  "ad-hoc",
  "app-store-connect",
  "enterprise",
]);

function value(env, name) {
  const raw = env?.[name];
  if (raw === undefined || raw === null) return "";
  return String(raw).trim();
}

function required(errors, env, name) {
  const resolved = value(env, name);
  if (!resolved) errors.push(`${name} is required`);
  return resolved;
}

export function validateMacosCredentials(env = process.env) {
  const errors = [];

  const identity = required(errors, env, "RETE_MACOS_SIGNING_IDENTITY");
  if (identity) {
    if (identity === "-") {
      errors.push("RETE_MACOS_SIGNING_IDENTITY must not be the ad-hoc identity \"-\"");
    } else if (!identity.startsWith("Developer ID Application:")) {
      errors.push(
        "RETE_MACOS_SIGNING_IDENTITY must name a Developer ID Application certificate " +
          "(for example \"Developer ID Application: Example Corp (TEAMID)\")",
      );
    }
  }
  required(errors, env, "RETE_MACOS_CERTIFICATE_BASE64");
  required(errors, env, "RETE_MACOS_CERTIFICATE_PASSWORD");

  const profile = value(env, "RETE_NOTARY_KEYCHAIN_PROFILE");
  const apiKey = value(env, "RETE_NOTARY_KEY_P8_BASE64") || value(env, "RETE_NOTARY_KEY_P8_PATH");
  const apiAny = Boolean(
    apiKey || value(env, "RETE_NOTARY_KEY_ID") || value(env, "RETE_NOTARY_ISSUER_ID"),
  );
  const apiComplete = Boolean(
    apiKey && value(env, "RETE_NOTARY_KEY_ID") && value(env, "RETE_NOTARY_ISSUER_ID"),
  );
  const appleAny = Boolean(
    value(env, "RETE_NOTARY_APPLE_ID") ||
      value(env, "RETE_NOTARY_PASSWORD") ||
      value(env, "RETE_NOTARY_TEAM_ID"),
  );
  const appleComplete = Boolean(
    value(env, "RETE_NOTARY_APPLE_ID") &&
      value(env, "RETE_NOTARY_PASSWORD") &&
      value(env, "RETE_NOTARY_TEAM_ID"),
  );

  let configuredModes = 0;
  if (profile) configuredModes += 1;
  if (apiAny) {
    if (apiComplete) {
      configuredModes += 1;
    } else {
      errors.push(
        "Incomplete App Store Connect API key notary credentials: set " +
          "RETE_NOTARY_KEY_P8_BASE64 (or RETE_NOTARY_KEY_P8_PATH), RETE_NOTARY_KEY_ID " +
          "and RETE_NOTARY_ISSUER_ID",
      );
    }
  }
  if (appleAny) {
    if (appleComplete) {
      configuredModes += 1;
    } else {
      errors.push(
        "Incomplete Apple ID notary credentials: set RETE_NOTARY_APPLE_ID, " +
          "RETE_NOTARY_PASSWORD and RETE_NOTARY_TEAM_ID",
      );
    }
  }
  if (profile && (apiAny || appleAny)) {
    errors.push(
      "Configure either RETE_NOTARY_KEYCHAIN_PROFILE or direct notary credentials, not both",
    );
  }
  if (configuredModes === 0) {
    errors.push(
      "Notary credentials are missing: configure the App Store Connect API key " +
        "(RETE_NOTARY_KEY_P8_BASE64, RETE_NOTARY_KEY_ID, RETE_NOTARY_ISSUER_ID) or " +
        "Apple ID (RETE_NOTARY_APPLE_ID, RETE_NOTARY_PASSWORD, RETE_NOTARY_TEAM_ID)",
    );
  }
  return errors;
}

export function validateIosCredentials(env = process.env) {
  const errors = [];
  required(errors, env, "RETE_IOS_TEAM_ID");

  const identity = required(errors, env, "RETE_IOS_SIGNING_IDENTITY");
  const exportMethod = value(env, "RETE_IOS_EXPORT_METHOD") || "development";
  if (!IOS_EXPORT_METHODS.includes(exportMethod)) {
    errors.push(
      `RETE_IOS_EXPORT_METHOD must be one of ${IOS_EXPORT_METHODS.join(", ")} ` +
        `(got "${exportMethod}")`,
    );
  }
  if (identity) {
    if (identity === "-") {
      errors.push("RETE_IOS_SIGNING_IDENTITY must not be the ad-hoc identity \"-\"");
    } else if (exportMethod === "development") {
      if (!/(Apple Development|iPhone Developer):/.test(identity)) {
        errors.push(
          "RETE_IOS_SIGNING_IDENTITY must name an Apple Development certificate for " +
            "RETE_IOS_EXPORT_METHOD=development",
        );
      }
    } else if (!/(Apple Distribution|iPhone Distribution):/.test(identity)) {
      errors.push(
        `RETE_IOS_SIGNING_IDENTITY must name an Apple Distribution certificate for ` +
          `RETE_IOS_EXPORT_METHOD=${exportMethod}`,
      );
    }
  }
  required(errors, env, "RETE_IOS_SIGNING_CERTIFICATE_BASE64");
  required(errors, env, "RETE_IOS_SIGNING_CERTIFICATE_PASSWORD");
  required(errors, env, "RETE_IOS_PROVISIONING_PROFILE_APP_BASE64");
  required(errors, env, "RETE_IOS_PROVISIONING_PROFILE_BROADCAST_BASE64");
  return errors;
}

export function validateCredentials(kind, env = process.env) {
  if (kind === "macos") return validateMacosCredentials(env);
  if (kind === "ios") return validateIosCredentials(env);
  throw new Error(`Usage: check-release-credentials.mjs <macos|ios> (got "${kind ?? ""}")`);
}

export function resolveExportMethod(env = process.env) {
  return value(env, "RETE_IOS_EXPORT_METHOD") || "development";
}

function main(argv = process.argv.slice(2)) {
  const [kind] = argv;
  let errors;
  try {
    errors = validateCredentials(kind, process.env);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`::error::${error}`);
    console.error(
      `::error::Release ${kind} signing credentials are incomplete; refusing to build an unsigned artifact`,
    );
    return 1;
  }
  if (kind === "ios") {
    console.log(
      `OK: iOS signing credentials present (export method: ${resolveExportMethod(process.env)})`,
    );
  } else {
    console.log("OK: macOS Developer ID signing and notarization credentials present");
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
