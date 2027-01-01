import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  RELEASE_METADATA_SCRIPT_ID,
  parseSupportReleaseMetadata,
  readOptedInReleaseMetadata,
  selectCustomerRelease,
  type ReleaseMetadataHost,
} from "../src/support/releaseMetadata.ts";

const BASE = "https://support.example.test/support/";
const SIG = "A".repeat(88);
const SHA = "a".repeat(64);

function release(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: "customer",
    platform: "windows",
    arch: "x64",
    channel: "stable",
    version: "1.2.0",
    url: "../downloads/rete-client-1.2.0-win-x64.exe",
    sha256: SHA,
    signature: { algorithm: "ed25519", keyId: "rete-release-2026", value: SIG },
    ...overrides,
  };
}

function doc(releases: unknown[]): Record<string, unknown> {
  return { schema: "rete.support.customer-releases.v1", releases };
}

function hostWith(entry: {
  tagName?: string;
  type?: string;
  src?: boolean;
  text?: string;
} | null): ReleaseMetadataHost {
  return {
    getElementById(id: string) {
      if (id !== RELEASE_METADATA_SCRIPT_ID || entry === null) return null;
      return {
        tagName: entry.tagName ?? "SCRIPT",
        getAttribute: (name: string) => (name === "type" ? (entry.type ?? "application/json") : null),
        hasAttribute: (name: string) => name === "src" && entry.src === true,
        textContent: entry.text ?? "",
      };
    },
  };
}

test("downloads are unavailable by default without opt-in release metadata", () => {
  assert.deepEqual(selectCustomerRelease(null, { platform: "windows", arch: "x64", channel: "stable" }), {
    status: "unavailable",
    reason: "no-metadata",
  });
  assert.equal(readOptedInReleaseMetadata(hostWith(null), BASE), null);
});

test("a strict customer package is selected and stays same-origin", () => {
  const catalog = parseSupportReleaseMetadata(doc([release()]), BASE);
  assert.ok(catalog);
  const selection = selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable" });
  assert.equal(selection.status, "available");
  if (selection.status !== "available") return;
  assert.equal(selection.release.role, "customer");
  assert.equal(selection.release.href, "/downloads/rete-client-1.2.0-win-x64.exe");
  assert.equal(selection.release.fileName, "rete-client-1.2.0-win-x64.exe");
  assert.equal(selection.release.version, "1.2.0");
  assert.equal(selection.release.signature.keyId, "rete-release-2026");
});

test("same-origin metadata is read only from an explicit inline JSON opt-in", () => {
  const text = JSON.stringify(doc([release()]));
  const catalog = readOptedInReleaseMetadata(hostWith({ text }), BASE);
  assert.ok(catalog);
  assert.equal(catalog.releases.length, 1);
  assert.equal(readOptedInReleaseMetadata(hostWith({ text, type: "text/plain" }), BASE), null);
  assert.equal(readOptedInReleaseMetadata(hostWith({ text, src: true }), BASE), null);
  assert.equal(readOptedInReleaseMetadata(hostWith({ text, tagName: "DIV" }), BASE), null);
  assert.equal(readOptedInReleaseMetadata(hostWith({ text: "{not json" }), BASE), null);
  assert.equal(readOptedInReleaseMetadata(hostWith({ text: "" }), BASE), null);
});

test("non-same-origin, non-http, or platform-mismatched artifact URLs are rejected", () => {
  const urls = [
    "https://cdn.other.test/rete-client.exe",
    "http://support.example.test/downloads/rete-client.exe",
    "javascript:alert(1)//.exe",
    "data:application/octet-stream;base64,AAAA.exe",
    "//cdn.other.test/rete-client.exe",
    "/downloads/rete-client.exe?token=1",
    "/downloads/rete-client.exe#frag",
    "/downloads/rete-client.dmg",
    "/downloads/rete-client.AppImage",
    "/downloads/rete\\client.exe",
    " /downloads/rete-client.exe",
    "",
  ];
  for (const url of urls) {
    assert.equal(parseSupportReleaseMetadata(doc([release({ url })]), BASE), null, url);
  }
  assert.ok(parseSupportReleaseMetadata(doc([release({ platform: "macos", url: "/downloads/rete-client.dmg" })]), BASE));
  assert.ok(parseSupportReleaseMetadata(doc([release({ platform: "linux", url: "/downloads/rete-client.AppImage" })]), BASE));
});

test("unsigned or malformed signature metadata fails closed", () => {
  const signatures: unknown[] = [
    undefined,
    null,
    {},
    { algorithm: "md5", keyId: "rete-release-2026", value: SIG },
    { algorithm: "ed25519", keyId: "", value: SIG },
    { algorithm: "ed25519", keyId: "rete release", value: SIG },
    { algorithm: "ed25519", keyId: "rete-release-2026", value: "" },
    { algorithm: "ed25519", keyId: "rete-release-2026", value: "not-base64!" },
    { algorithm: "ed25519", keyId: "rete-release-2026", value: "AAAA" },
    { algorithm: "ed25519", keyId: "rete-release-2026", value: SIG, extra: true },
  ];
  for (const signature of signatures) {
    const entry = release();
    if (signature === undefined) delete entry.signature;
    else entry.signature = signature;
    assert.equal(parseSupportReleaseMetadata(doc([entry]), BASE), null, JSON.stringify(signature));
  }
});

test("malformed catalog entries fail closed instead of partially enabling downloads", () => {
  const badEntries: Record<string, unknown>[] = [
    release({ sha256: "A".repeat(64) }),
    release({ sha256: "a".repeat(63) }),
    release({ version: "1.2" }),
    release({ version: "v1.2.0" }),
    release({ role: "installer" }),
    release({ arch: "ia32" }),
    release({ channel: "nightly" }),
    release({ platform: "android" }),
    release({ url: "/downloads/../client.exe" }),
    { ...release(), extra: true },
  ];
  for (const bad of badEntries) {
    assert.equal(parseSupportReleaseMetadata(doc([bad]), BASE), null, JSON.stringify(bad));
  }
  assert.equal(parseSupportReleaseMetadata({ schema: "wrong", releases: [release()] }, BASE), null);
  assert.equal(parseSupportReleaseMetadata(doc([]), BASE), null);
  assert.equal(parseSupportReleaseMetadata({ schema: "rete.support.customer-releases.v1", releases: [release()], extra: 1 }, BASE), null);
  assert.equal(parseSupportReleaseMetadata(doc([release(), release({ url: "https://other.test/x.exe" })]), BASE), null);
});

test("selection strictly matches OS, architecture, and channel", () => {
  const catalog = parseSupportReleaseMetadata(
    doc([
      release({ platform: "windows", arch: "x64", channel: "stable" }),
      release({ platform: "macos", arch: "arm64", channel: "stable", url: "/downloads/rete-client-mac-arm64.dmg" }),
    ]),
    BASE,
  );
  assert.ok(catalog);
  assert.equal(selectCustomerRelease(catalog, { platform: "linux", arch: "x64", channel: "stable" }).status, "unavailable");
  assert.deepEqual(selectCustomerRelease(catalog, { platform: "macos", arch: "x64", channel: "stable" }), {
    status: "unavailable",
    reason: "no-package",
  });
  assert.deepEqual(selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "beta" }), {
    status: "unavailable",
    reason: "no-package",
  });
  assert.deepEqual(selectCustomerRelease(catalog, { platform: "browser", arch: "x64", channel: "stable" }), {
    status: "unavailable",
    reason: "unsupported-environment",
  });
  assert.equal(selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable" }).status, "available");
});

test("another role's installer is never substituted for a missing customer package", () => {
  const catalog = parseSupportReleaseMetadata(
    doc([release({ role: "agent", platform: "macos", url: "/downloads/rete-agent.dmg" })]),
    BASE,
  );
  assert.ok(catalog);
  assert.deepEqual(selectCustomerRelease(catalog, { platform: "macos", arch: "x64", channel: "stable" }), {
    status: "unavailable",
    reason: "not-customer",
  });
  assert.equal(selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable" }).status, "unavailable");
});

test("version selection is exact when requested and otherwise the highest customer version", () => {
  const catalog = parseSupportReleaseMetadata(
    doc([
      release({ version: "1.2.0", url: "/downloads/rete-client-1.2.0.exe" }),
      release({ version: "1.10.0", url: "/downloads/rete-client-1.10.0.exe" }),
      release({ version: "1.3.0" }),
    ]),
    BASE,
  );
  assert.ok(catalog);
  const latest = selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable" });
  assert.equal(latest.status, "available");
  if (latest.status === "available") assert.equal(latest.release.version, "1.10.0");

  const exact = selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable", version: "1.2.0" });
  assert.equal(exact.status, "available");
  if (exact.status === "available") assert.equal(exact.release.version, "1.2.0");

  assert.deepEqual(
    selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable", version: "9.0.0" }),
    { status: "unavailable", reason: "version-not-found" },
  );
  assert.deepEqual(
    selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable", version: "bad" }),
    { status: "unavailable", reason: "invalid-version" },
  );
});

test("duplicate customer packages for the same top version are not guessed between", () => {
  const catalog = parseSupportReleaseMetadata(
    doc([
      release({ version: "1.2.0", url: "/downloads/rete-client-a.exe" }),
      release({ version: "1.2.0", url: "/downloads/rete-client-b.exe" }),
    ]),
    BASE,
  );
  assert.ok(catalog);
  assert.deepEqual(selectCustomerRelease(catalog, { platform: "windows", arch: "x64", channel: "stable" }), {
    status: "unavailable",
    reason: "ambiguous-package",
  });
});

test("support portals never show a false sent status and keep retry data only in memory", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(source, /type SubmitStatus = "idle" \| "unavailable";/);
  assert.doesNotMatch(source, /type SubmitStatus[^;]*"(?:sent|submitted|received|ticketed)"/);
  assert.match(source, /setStatus\("unavailable"\);/);
  assert.doesNotMatch(source, /setStatus\("(?:sent|submitted|received|ticketed)"\)/);
  assert.match(source, /localStorage\.setItem\(LANG_KEY, lang\)/);
  assert.doesNotMatch(source, /localStorage\.setItem\((?!LANG_KEY)/);
  assert.doesNotMatch(source, /sessionStorage/);
  assert.match(source, /data-testid="offline-submission-warning"/);
  assert.match(source, /data-testid="submission-unavailable"/);
  assert.match(source, /data-testid="submit-customer-support-btn"/);
  assert.match(source, /data-testid="customer-name-input"/);
  assert.match(source, /data-testid="customer-agent-code-input"/);
  assert.match(source, /data-testid="customer-note-input"/);
  assert.match(source, /data-testid="clear-inputs-btn"/);
  assert.match(source, /data-testid="clear-inputs-status"/);
});

test("download cards are wired to validated metadata while preserving existing test ids", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const main = readFileSync(new URL("../src/support/main.tsx", import.meta.url), "utf8");
  assert.match(source, /releaseCatalog\?: ReleaseCatalog \| null;/);
  assert.match(source, /releaseCatalog = null/);
  assert.match(source, /selectCustomerRelease\(releaseCatalog, \{ platform: platformId, arch, channel \}\)/);
  assert.match(source, /download=\{selection\.release\.fileName\}/);
  assert.doesNotMatch(source, /https?:\/\/[^"']*\.(?:exe|dmg|AppImage)/);
  assert.match(main, /readOptedInReleaseMetadata\(document, window\.location\.href\)/);
  assert.match(source, /data-testid="customer-client-download-section"/);
  assert.match(source, /data-testid={`download-card-\$\{platformId\}`}/);
  assert.match(source, /data-testid={`download-btn-\$\{platformId\}`}/);
  assert.match(source, /data-testid={`download-reason-\$\{platformId\}`}/);
  assert.match(source, /data-testid={`download-release-\$\{platformId\}`}/);
  assert.match(source, /data-testid="download-unavailable-note"/);
  assert.match(source, /data-testid="download-arch-select"/);
  assert.match(source, /data-testid="download-channel-select"/);
});

test("support portal carries the information sections that the customer client omits", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/support/referenceParity.css", import.meta.url), "utf8");
  assert.match(source, /rete-public rp-support-portal/);
  assert.match(source, /id="rp-guide"/);
  assert.match(source, /id="rp-faq"/);
  assert.match(source, /className="rp-guide-grid"/);
  assert.match(source, /className="rp-faq-list"/);
  assert.match(source, /className="rp-fruit-desc"/);
  assert.match(css, /Information-rich support portal layout/);
  assert.match(css, /grid-template-columns: minmax\(0, 1\.35fr\) minmax\(320px, 0\.65fr\)/);
});

test("support portal header uses single icon toggles for language and theme", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/support/referenceParity.css", import.meta.url), "utf8");
  assert.match(source, /data-testid="lang-toggle"/);
  assert.match(source, /data-testid="theme-toggle"/);
  assert.match(source, /<IconLanguage \/>/);
  assert.match(source, /theme === "dark" \? <IconSun \/> : <IconMoon \/>/);
  assert.doesNotMatch(source, /data-testid=\{`lang-\$\{option\}`\}/);
  assert.doesNotMatch(source, /data-testid=\{`theme-\$\{option\}`\}/);
  assert.match(css, /\.rete-public \.rp-icon-btn/);
});
