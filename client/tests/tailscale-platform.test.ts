import assert from "node:assert/strict";
import { test } from "node:test";
import { tailscaleCapabilities, tailscalePlatform } from "../src/lib/tailscale-platform.ts";

const none = { discovery: false, accounts: false, platformStatus: false };
const mac = { discovery: true, accounts: true, platformStatus: false, platform: "mac" };
const windows = { discovery: true, accounts: false, platformStatus: true, platform: "windows" };
const linux = { discovery: true, accounts: false, platformStatus: true, platform: "linux" };

test("desktop capability matrix keeps accounts on macOS and status-only on Windows/Linux", () => {
  const cases = [
    ["macOS desktop with lookup", { desktopBuild: true, apiKind: "desktop", platform: "MacIntel", hasLookup: true }, mac],
    ["Windows desktop with lookup", { desktopBuild: true, apiKind: "desktop", platform: "Win32", hasLookup: true }, windows],
    ["Linux desktop with lookup", { desktopBuild: true, apiKind: "desktop", platform: "Linux x86_64", hasLookup: true }, linux],
    ["web on macOS", { desktopBuild: false, apiKind: "web", platform: "MacIntel", hasLookup: true }, { ...none, platform: "mac" }],
    ["web on Windows", { desktopBuild: false, apiKind: "web", platform: "Win32", hasLookup: true }, { ...none, platform: "windows" }],
    ["web on Linux", { desktopBuild: false, apiKind: "web", platform: "Linux x86_64", hasLookup: true }, { ...none, platform: "linux" }],
    ["web build with desktop api", { desktopBuild: false, apiKind: "desktop", platform: "MacIntel", hasLookup: true }, { ...none, platform: "mac" }],
    ["desktop build with web api", { desktopBuild: true, apiKind: "web", platform: "MacIntel", hasLookup: true }, { ...none, platform: "mac" }],
    ["desktop build without lookup on macOS", { desktopBuild: true, apiKind: "desktop", platform: "MacIntel", hasLookup: false }, { ...none, platform: "mac" }],
    ["desktop build without lookup on Windows", { desktopBuild: true, apiKind: "desktop", platform: "Win32", hasLookup: false }, { ...none, platform: "windows" }],
    ["desktop build without lookup on Linux", { desktopBuild: true, apiKind: "desktop", platform: "Linux x86_64", hasLookup: false }, { ...none, platform: "linux" }],
  ] as const;
  for (const [name, input, expected] of cases) {
    const caps = tailscaleCapabilities(input);
    assert.deepEqual(caps, expected, name);
    assert.ok(Object.isFrozen(caps), `${name}: capabilities must be frozen`);
  }
});

test("capabilities are mutually exclusive: accounts only macOS, status only Windows/Linux", () => {
  for (const platform of ["MacIntel", "Win32", "Linux x86_64"]) {
    const caps = tailscaleCapabilities({ desktopBuild: true, apiKind: "desktop", platform, hasLookup: true });
    assert.ok(!(caps.accounts && caps.platformStatus), platform);
    assert.equal(caps.accounts, caps.platform === "mac", platform);
    assert.equal(caps.platformStatus, caps.platform !== "mac", platform);
    assert.equal(caps.discovery, true, platform);
  }
});

test("unknown platforms fail closed as other and never fall back to Linux", () => {
  for (const platform of ["", "SunOS", "FreeBSD amd64", "Darwin", "Android", "iOS", undefined, null, 42]) {
    assert.equal(tailscalePlatform(platform), "other", String(platform));
    const caps = tailscaleCapabilities({
      desktopBuild: true,
      apiKind: "desktop",
      platform: platform as string,
      hasLookup: true,
    });
    assert.deepEqual(caps, { ...none, platform: "other" }, String(platform));
  }
});

test("missing helper inputs fail closed", () => {
  assert.deepEqual(tailscaleCapabilities(), { ...none, platform: "other" });
  assert.deepEqual(
    tailscaleCapabilities({ desktopBuild: true, apiKind: "desktop", platform: "MacIntel" }),
    { ...none, platform: "mac" },
  );
  assert.deepEqual(
    tailscaleCapabilities({ apiKind: "desktop", platform: "Win32", hasLookup: true }),
    { ...none, platform: "windows" },
  );
  assert.deepEqual(
    tailscaleCapabilities({ desktopBuild: true, apiKind: "desktop", hasLookup: true }),
    { ...none, platform: "other" },
  );
});
