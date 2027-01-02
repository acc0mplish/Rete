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
import {
  clearKey as clearTicketKey,
  ensureKey as ensureTicketKey,
  isTicketHostStopPending,
  readKey as readTicketKey,
} from "../src/lib/supportTicket.ts";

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
  assert.match(source, /data-testid="customer-note-input"/);
  assert.match(source, /data-testid="clear-inputs-btn"/);
  assert.match(source, /data-testid="clear-inputs-status"/);

  // The customer neither enters nor sees a support/agent code, and the portal never renders a ticket id.
  assert.doesNotMatch(source, /data-testid="customer-agent-code-input"/);
  assert.doesNotMatch(source, /agentCode|agent-code|customer-agent-code/i);
  assert.doesNotMatch(source, /data-testid="[^"]*(?:ticket-id|ticket-number|agent-number|support-code)[^"]*"/i);
  assert.doesNotMatch(source, /ticketRecord\.(?:id|code|codeExpiresAt)\b/);
  for (const label of [
    /지원\s*번호/,
    /지원\s*코드/,
    /상담원\s*번호/,
    /상담원\s*코드/,
    /Support\s*code/i,
    /Agent\s*(?:code|number)/i,
    /Ticket\s*(?:ID|number)/i,
  ]) {
    assert.doesNotMatch(source, label);
  }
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

type FakeStorageOptions = {
  failSet?: boolean;
  unavailable?: boolean;
};

function fakeStorage(options: FakeStorageOptions = {}) {
  const data = new Map<string, string>();
  return {
    data,
    get length() {
      return data.size;
    },
    clear() {
      if (options.unavailable) throw new Error("storage unavailable");
      data.clear();
    },
    getItem(key: string) {
      if (options.unavailable) throw new Error("storage unavailable");
      return data.has(key) ? data.get(key) ?? null : null;
    },
    key(index: number) {
      if (options.unavailable) throw new Error("storage unavailable");
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      if (options.unavailable) throw new Error("storage unavailable");
      data.delete(key);
    },
    setItem(key: string, value: string) {
      if (options.unavailable || options.failSet) throw new Error("storage write failed");
      data.set(key, String(value));
    },
  };
}

function installFakeSessionStorage(storage: unknown): () => void {
  const holder = globalThis as unknown as { window?: unknown };
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previous = holder.window;
  holder.window = { sessionStorage: storage };
  return () => {
    if (hadWindow) holder.window = previous;
    else delete holder.window;
  };
}

test("readKey does not resurrect a persisted key removed from storage", () => {
  const store = fakeStorage();
  const restore = installFakeSessionStorage(store);
  try {
    clearTicketKey();
    const created = ensureTicketKey();
    assert.equal(readTicketKey(), created);
    store.data.clear();
    assert.equal(readTicketKey(), null);
    const replacement = ensureTicketKey();
    assert.notEqual(replacement, created);
    assert.equal(readTicketKey(), replacement);
    clearTicketKey();
    assert.equal(readTicketKey(), null);
  } finally {
    restore();
  }
});

test("readKey keeps a same-page memory fallback when storage fails or is unavailable", () => {
  const failing = fakeStorage({ failSet: true });
  let restore = installFakeSessionStorage(failing);
  try {
    clearTicketKey();
    const key = ensureTicketKey();
    assert.equal(failing.data.size, 0);
    assert.equal(readTicketKey(), key);
    assert.equal(ensureTicketKey(), key);
    clearTicketKey();
    assert.equal(readTicketKey(), null);
  } finally {
    restore();
  }

  const unavailable = fakeStorage({ unavailable: true });
  restore = installFakeSessionStorage(unavailable);
  try {
    clearTicketKey();
    const key = ensureTicketKey();
    assert.equal(readTicketKey(), key);
    clearTicketKey();
    assert.equal(readTicketKey(), null);
  } finally {
    restore();
  }
});

test("terminal tickets remain host-stop pending until the stop is confirmed", () => {
  for (const state of ["cancelled", "closed", "expired"] as const) {
    for (const hostState of ["starting", "connected", "stopping", "failed"] as const) {
      assert.equal(isTicketHostStopPending({ state, hostState }), true, `${state}/${hostState}`);
    }
    for (const hostState of ["none", "stopped", undefined] as const) {
      assert.equal(isTicketHostStopPending({ state, hostState }), false, `${state}/${hostState}`);
    }
  }
  for (const state of ["waiting", "assigned", "active"] as const) {
    assert.equal(isTicketHostStopPending({ state, hostState: "stopping" }), false, state);
    assert.equal(isTicketHostStopPending({ state, hostState: "failed" }), false, state);
  }
  assert.equal(isTicketHostStopPending(null), false);
  assert.equal(isTicketHostStopPending(undefined), false);
});

test("support portal displays pending host confirmation before terminal states", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(source, /if \(isTicketHostStopPending\(record\)\) return "hostStopPending";/);
  assert.match(source, /hostStopPending: "기기 종료 확인 대기 중"/);
  assert.match(source, /hostStopPending: "Waiting for device stop confirmation"/);
  assert.match(source, /if \(isTicketHostStopPending\(ticketRecord\)\) return;/);
  assert.match(source, /disabled=\{isBusy \|\| hostStopPending\}/);
});

test("support portal pins the visible ticket and reloads after a persisted pageshow", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(source, /pinnedRef\.current = \{ key: createdKey, requestIdentity: requestIdentityOf\(created\) \?\? "" \};/);
  assert.match(
    source,
    /const handleCancel = async \(\) => \{[\s\S]*?if \(!pinned \|\| !ticketRecord \|\| key !== pinned\.key \|\| requestIdentityOf\(ticketRecord\) !== pinned\.requestIdentity\)[\s\S]*?await sendTicket\(\{ action: "cancel", key \}\)/,
  );
  assert.match(
    source,
    /const updated = await sendTicket\(\{ action: "cancel", key \}\);[\s\S]*?if \(generationRef\.current !== gen\) return;[\s\S]*?requestIdentityOf\(updated\) !== expectedId \|\|[\s\S]*?pinnedRef\.current\?\.key !== key \|\|[\s\S]*?pinnedRef\.current\?\.requestIdentity !== expectedId/,
  );
  assert.match(source, /if \(generationRef\.current !== gen\) return;/);
  assert.match(source, /readTicketKey\(\) !== key/);
  assert.match(source, /event\.persisted/);
  assert.match(source, /setGated\(true\)/);
  assert.match(source, /restoreCurrentKey\(gen\)/);
});

test("persisted restore retains host-stop pending evidence and key across missing or disabled status", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const pageshow = source.slice(
    source.indexOf("const handlePageShow"),
    source.indexOf('window.addEventListener("pagehide"'),
  );
  assert.ok(pageshow.length > 0);
  assert.match(source, /pendingStopRef = useRef<\{ key: string; requestIdentity: string \} \| null>\(null\)/);
  // Resetting visible private state must not drop pending evidence.
  assert.doesNotMatch(pageshow, /pendingStopRef\.current/);
  assert.doesNotMatch(pageshow, /clearTicketKey\(\)/);
  // Old evidence is not reused for another key or identity, and unrelated responses never clear it.
  assert.match(
    source,
    /const retainedPending =\s*\(ticketRecord !== null &&\s*\(ticketRecord\.hostState === "stopping" \|\| ticketRecord\.hostState === "failed"\)\) \|\|\s*\(ticketRecord !== null &&[\s\S]*?pinnedTicket\.key === currentPrivateKey &&[\s\S]*?pinnedTicket\.requestIdentity === visibleIdentity &&[\s\S]*?hasPendingStop\(currentPrivateKey, visibleIdentity\)\);/,
  );
  const observe = source.slice(
    source.indexOf("const observeTicket"),
    source.indexOf("useEffect(() => {", source.indexOf("const observeTicket")),
  );
  assert.ok(observe.length > 0);
  assert.doesNotMatch(observe, /pending\.key !== key/);
  assert.match(
    observe,
    /current\.key === key &&\s*current\.requestIdentity === identity &&\s*isHostStoppedConfirmation\(record\)[\s\S]*?pendingStopRef\.current = null;/,
  );
  // Pending clears only on an explicit stopped confirmation from the same request.
  assert.match(
    source,
    /function isHostStoppedConfirmation\(record: Ticket\): boolean \{[\s\S]*?TERMINAL_STATES\.includes\(record\.state\) && record\.hostState === "stopped"[\s\S]*?\}/,
  );
  assert.match(
    source,
    /current\.key === key &&\s*current\.requestIdentity === identity &&\s*isHostStoppedConfirmation\(record\)[\s\S]*?pendingStopRef\.current = null;/,
  );
  // Missing/unsupported/transient restore responses keep the key when pending and stay gated.
  assert.match(source, /if \(classified === "missing" && !hasPendingStop\(key\)\)/);
  assert.match(source, /setFlowError\("restore"\);\s*setGate\(true\);/);
  assert.match(
    source,
    /hasPendingStop\(key, expectedId\) \|\|[\s\S]*?ticketRecord !== null && isTicketHostStopPending\(ticketRecord\)/,
  );
  assert.match(source, /if \(hasPendingStop\(pinned\.key, pinned\.requestIdentity\)\) return;/);
  // Stale none/unknown responses never clear retained pending evidence.
  assert.match(
    source,
    /const hostStopPending =\s*ticketRecord !== null && \(isTicketHostStopPending\(ticketRecord\) \|\| retainedPending\);/,
  );
  assert.match(
    source,
    /retainedPending\s*\?\s*isTerminal\s*\?\s*"hostStopPending"\s*:\s*"stopPending"\s*:\s*resolveReceiptState\(ticketRecord, receiptMeta\)/,
  );
});

test("nonterminal retained stop pending keeps actual state and stopPending hint", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  // Nonterminal tickets show their actual state while using the existing stopPending wording.
  assert.match(
    source,
    /const receiptStateLabel =\s*ticketRecord && retainedPending && !isTerminal\s*\?\s*copy\.request\.receipt\.states\[ticketRecord\.state\]\s*:\s*receiptStatus\s*\?\s*copy\.request\.receipt\.states\[receiptStatus\]\s*:\s*"";/,
  );
  assert.match(source, /const receiptHint = receiptStatus \? copy\.request\.receipt\.hints\[receiptStatus\] : "";/);
  assert.match(
    source,
    /stopPending: "기기 연결 종료를 처리하고 있습니다\. 종료가 확인되면 상태를 새로고침해 주세요\."/,
  );
  assert.match(
    source,
    /stopPending: "Stopping the device connection\. Refresh the status to confirm once it has stopped\."/,
  );
  // Terminal pending copy remains unchanged.
  assert.match(source, /hostStopPending:\s*"요청은 종료되었지만 기기 연결이 완전히 멈췄다는 확인을 기다리고 있습니다/);
  assert.match(source, /hostStopPending:\s*"The request has ended, but we're still waiting for the device connection/);
  // Nonterminal tickets retain refresh and cancel controls; only terminal tickets use new-request.
  assert.match(source, /data-testid="refresh-ticket-btn"[\s\S]*?disabled=\{isBusy\}[\s\S]*?onClick=\{handleRefresh\}/);
  assert.match(
    source,
    /\{!isTerminal \? \([\s\S]*?data-testid="cancel-ticket-btn"[\s\S]*?onClick=\{handleCancel\}[\s\S]*?\) : \(/,
  );
});

test("revoked active sessions observe stopping or failed host state and release pending on stopped", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /if \(\s*isTicketHostStopPending\(record\) \|\|\s*record\.hostState === "stopping" \|\|\s*record\.hostState === "failed"\s*\) \{\s*pendingStopRef\.current = \{ key, requestIdentity: identity \};\s*rememberHostStop\(key, identity\);\s*return;\s*\}/,
  );
  // Stopped releases evidence for the same key and identity even while the ticket is still assigned.
  assert.match(
    source,
    /function isHostStoppedConfirmation\(record: Ticket\): boolean \{[\s\S]*?return record\.hostState === "stopped";\s*\}/,
  );
  assert.match(
    source,
    /if \(isTicketHostStopPending\(ticketRecord\)\) return;\s*if \(ticketRecord\.hostState === "stopping" \|\| ticketRecord\.hostState === "failed"\) return;/,
  );
});

test("failed manual refresh in pending state masks ticket and gates explicit retry without dropping key evidence", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const refresh = source.slice(source.indexOf("const handleRefresh"), source.indexOf("const handleCancel"));
  assert.ok(refresh.length > 0);
  assert.match(
    refresh,
    /const pendingThisRequest =\s*hasPendingStop\(key, expectedId\) \|\|\s*hasPendingStop\(key\) \|\|\s*\(ticketRecord !== null && isTicketHostStopPending\(ticketRecord\)\) \|\|\s*\(ticketRecord !== null &&\s*\(ticketRecord\.hostState === "stopping" \|\| ticketRecord\.hostState === "failed"\)\);/,
  );
  assert.match(
    refresh,
    /if \(classified === "missing" && !pendingThisRequest\) \{[\s\S]*?clearTicketKey\(\);\s*forgetPendingFor\(key\);/,
  );
  assert.match(
    refresh,
    /\} else if \(pendingThisRequest\) \{[\s\S]*?setTicketRecord\(null\);\s*setGate\(true\);\s*setFlowError\("refresh"\);\s*\}/,
  );
  const catchPart = refresh.slice(refresh.indexOf("} catch (error)"));
  const pendingStart = catchPart.indexOf("} else if (pendingThisRequest)");
  const pendingEnd = catchPart.indexOf("} else {", pendingStart);
  assert.ok(pendingStart >= 0 && pendingEnd > pendingStart);
  const pendingBranch = catchPart.slice(pendingStart, pendingEnd);
  assert.doesNotMatch(pendingBranch, /clearTicketKey|pendingStopRef|pinnedRef/);
  // No automatic retry loop from the failure path; the existing explicit retry drives restore.
  assert.doesNotMatch(catchPart, /restoreCurrentKey\(|sendTicket\(/);
  assert.match(source, /data-testid="reload-ticket-btn"/);
});

test("failed cancel in pending state masks ticket and keeps key evidence for explicit retry", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const cancel = source.slice(source.indexOf("const handleCancel"), source.indexOf("const handleNewRequest"));
  assert.ok(cancel.length > 0);
  assert.match(
    cancel,
    /const pendingThisRequest =\s*hasPendingStop\(key, expectedId\) \|\|\s*hasPendingStop\(key\) \|\|\s*\(ticketRecord !== null && isTicketHostStopPending\(ticketRecord\)\) \|\|\s*\(ticketRecord !== null &&\s*\(ticketRecord\.hostState === "stopping" \|\| ticketRecord\.hostState === "failed"\)\);/,
  );
  assert.match(
    cancel,
    /if \(classified === "missing" && !pendingThisRequest\) \{[\s\S]*?clearTicketKey\(\);\s*forgetPendingFor\(key\);/,
  );
  assert.match(
    cancel,
    /\} else if \(pendingThisRequest\) \{[\s\S]*?setTicketRecord\(null\);\s*setGate\(true\);\s*setFlowError\(classified === "conflict" \? "conflict" : "cancel"\);\s*\}/,
  );
  const catchPart = cancel.slice(cancel.indexOf("} catch (error)"));
  const pendingStart = catchPart.indexOf("} else if (pendingThisRequest)");
  const pendingEnd = catchPart.indexOf("} else if (classified", pendingStart);
  assert.ok(pendingStart >= 0 && pendingEnd > pendingStart);
  const pendingBranch = catchPart.slice(pendingStart, pendingEnd);
  assert.doesNotMatch(pendingBranch, /clearTicketKey|pendingStopRef|pinnedRef/);
  assert.doesNotMatch(catchPart, /pendingStopRef\.current = null/);
});

test("pending stop evidence survives same-key pageshow and missing or error status without deletion", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /const forgetPendingFor = \(key: string\) => \{[\s\S]*?pending\.key === key[\s\S]*?pendingStopRef\.current = null;/,
  );
  const restore = source.slice(
    source.indexOf("const restoreCurrentKey"),
    source.indexOf("useEffect(() => {", source.indexOf("const restoreCurrentKey")),
  );
  assert.ok(restore.length > 0);
  assert.match(restore, /if \(classified === "missing" && !hasPendingStop\(key\)\) \{[\s\S]*?forgetPendingFor\(key\);/);
  assert.match(restore, /else \{[\s\S]*?setTicketRecord\(null\);\s*setFlowError\("restore"\);\s*setGate\(true\);/);
  const probe = source.slice(source.indexOf("const probe = async"), source.indexOf("void probe();"));
  assert.ok(probe.length > 0);
  assert.match(probe, /if \(classified === "missing" && !hasPendingStop\(key\)\) \{[\s\S]*?forgetPendingFor\(key\);/);
  const probeCatch = probe.slice(probe.indexOf("} catch (error) {"));
  const probeErrorBranchStart = probeCatch.indexOf("} else {");
  const probeFinallyStart = probeCatch.indexOf("} finally {", probeErrorBranchStart);
  assert.ok(probeErrorBranchStart >= 0 && probeFinallyStart > probeErrorBranchStart);
  const probeErrorBranch = probeCatch.slice(probeErrorBranchStart, probeFinallyStart);
  assert.doesNotMatch(probeErrorBranch, /hasPendingStop/);
  assert.match(probeErrorBranch, /setTicketRecord\(null\);/);
  assert.match(probeErrorBranch, /setFlowError\("restore"\);/);
  assert.match(probeErrorBranch, /setGate\(true\);/);
  // The cross-tab pageshow teardown never drops evidence or the persistent key.
  const pageshow = source.slice(
    source.indexOf("const handlePageShow"),
    source.indexOf('window.addEventListener("pagehide"'),
  );
  assert.doesNotMatch(pageshow, /pendingStopRef|clearTicketKey/);
  // Observing a none/missing/unknown status response leaves pending evidence intact.
  const observe = source.slice(
    source.indexOf("const observeTicket"),
    source.indexOf("useEffect(() => {", source.indexOf("const observeTicket")),
  );
  assert.match(
    observe,
    /isTicketHostStopPending\(record\) \|\|\s*record\.hostState === "stopping" \|\|\s*record\.hostState === "failed"/,
  );
  assert.doesNotMatch(observe, /record\.hostState === "none"/);
});

test("host-stop evidence uses the tab helper and clears only for matching stopped records or key removal", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /import \{[\s\S]*?forgetHostStop,[\s\S]*?readHostStopId,[\s\S]*?rememberHostStop,[\s\S]*?\} from "\.\.\/lib\/supportTicket";/,
  );
  const hasPending = source.slice(source.indexOf("const hasPendingStop"), source.indexOf("const forgetPendingFor"));
  assert.ok(hasPending.length > 0);
  assert.match(hasPending, /if \(!key\) return false;/);
  assert.match(hasPending, /const storedId = readHostStopId\(key\);/);
  assert.match(hasPending, /return storedId === identity;/);
  const forget = source.slice(source.indexOf("const forgetPendingFor"), source.indexOf("const currentPrivateKey"));
  assert.ok(forget.length > 0);
  assert.match(forget, /forgetHostStop\(key, pending\.requestIdentity\);/);
  assert.match(
    forget,
    /const storedId = readHostStopId\(key\);\s*if \(storedId !== null\) \{\s*forgetHostStop\(key, storedId\);\s*\}/,
  );
  const observe = source.slice(
    source.indexOf("const observeTicket"),
    source.indexOf("useEffect(() => {", source.indexOf("const observeTicket")),
  );
  assert.ok(observe.length > 0);
  assert.match(observe, /pendingStopRef\.current = \{ key, requestIdentity: identity \};\s*rememberHostStop\(key, identity\);/);
  assert.match(
    observe,
    /const storedId = readHostStopId\(key\);[\s\S]*?current\.key === key &&\s*current\.requestIdentity === identity &&\s*isHostStoppedConfirmation\(record\)[\s\S]*?pendingStopRef\.current = null;\s*forgetHostStop\(key, identity\);/,
  );
  assert.doesNotMatch(observe, /record\.hostState === "none"/);
  const observeClear = observe.slice(observe.indexOf("const storedId = readHostStopId(key);"));
  assert.doesNotMatch(observeClear, /forgetHostStop\(key, (?!identity)/);
  // Legitimate key removal also forgets the persisted marker for that key.
  const restore = source.slice(
    source.indexOf("const restoreCurrentKey"),
    source.indexOf("useEffect(() => {", source.indexOf("const restoreCurrentKey")),
  );
  const noKeyBranch = restore.slice(
    restore.indexOf("if (!key) {"),
    restore.indexOf("busyRef.current = true;", restore.indexOf("if (!key) {")),
  );
  assert.match(noKeyBranch, /if \(pending\) forgetPendingFor\(pending\.key\);/);
  assert.match(noKeyBranch, /if \(pinned\) forgetPendingFor\(pinned\.key\);/);
  const newRequest = source.slice(source.indexOf("const handleNewRequest"), source.indexOf("const handleRetryReload"));
  assert.match(newRequest, /clearTicketKey\(\);\s*forgetPendingFor\(pinned\.key\);/);
  assert.doesNotMatch(source, /sessionStorage/);
});

test("cold initial status failures with a retained key gate the form until an explicit reload succeeds", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const probe = source.slice(source.indexOf("const probe = async"), source.indexOf("void probe();"));
  assert.ok(probe.length > 0);
  const probeCatch = probe.slice(probe.indexOf("} catch (error) {"));
  const missingStart = probeCatch.indexOf('if (classified === "missing" && !hasPendingStop(key))');
  const elseStart = probeCatch.indexOf("} else {", missingStart);
  const finallyStart = probeCatch.indexOf("} finally {", elseStart);
  assert.ok(missingStart >= 0 && elseStart > missingStart && finallyStart > elseStart);
  assert.match(probeCatch, /if \(readTicketKey\(\) !== key\) return;\s*if \(classified === "missing" && !hasPendingStop\(key\)\)/);
  const missingBranch = probeCatch.slice(missingStart, elseStart);
  assert.match(missingBranch, /clearTicketKey\(\);\s*forgetPendingFor\(key\);/);
  assert.match(missingBranch, /setGate\(false\);/);
  // Transient errors with a retained key and 404s with pending stop evidence both take this branch.
  const retainedBranch = probeCatch.slice(elseStart, finallyStart);
  assert.doesNotMatch(retainedBranch, /hasPendingStop|clearTicketKey|forgetPendingFor/);
  assert.match(retainedBranch, /setTicketRecord\(null\);/);
  assert.match(retainedBranch, /setFlowError\("restore"\);/);
  assert.match(retainedBranch, /setGate\(true\);/);
  // Success observes the restored ticket and reopens the form only after verification.
  assert.match(probe, /if \(readTicketKey\(\) !== key\) return;\s*observeTicket\(key, restored\);[\s\S]*?setGate\(false\);/);
  assert.match(
    source,
    /const handleRetryReload = \(\) => \{[\s\S]*?if \(busyRef\.current \|\| !gateRef\.current\) return;[\s\S]*?void restoreCurrentKey\(generationRef\.current\);/,
  );
  assert.match(source, /data-testid="reload-ticket-btn"[\s\S]*?disabled=\{isBusy\}[\s\S]*?onClick=\{handleRetryReload\}/);
});

test("manual refresh and cancel failures in pending state hide the receipt and gate explicit reload without dropping evidence", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  for (const [name, next] of [
    ["handleRefresh", "handleCancel"],
    ["handleCancel", "handleNewRequest"],
  ] as const) {
    const fn = source.slice(source.indexOf(`const ${name}`), source.indexOf(`const ${next}`));
    assert.ok(fn.length > 0, name);
    const catchPart = fn.slice(fn.indexOf("} catch (error)"));
    const pendingStart = catchPart.indexOf("} else if (pendingThisRequest)");
    assert.ok(pendingStart >= 0, name);
    const pendingEnd = catchPart.indexOf(
      catchPart.includes("} else if (classified") ? "} else if (classified" : "} else {",
      pendingStart,
    );
    assert.ok(pendingEnd > pendingStart, name);
    const pendingBranch = catchPart.slice(pendingStart, pendingEnd);
    assert.match(pendingBranch, /setTicketRecord\(null\);/);
    assert.match(pendingBranch, /setGate\(true\);/);
    assert.doesNotMatch(
      pendingBranch,
      /clearTicketKey|forgetPendingFor|forgetHostStop|rememberHostStop|pendingStopRef|pinnedRef/,
    );
  }
  const restore = source.slice(
    source.indexOf("const restoreCurrentKey"),
    source.indexOf("useEffect(() => {", source.indexOf("const restoreCurrentKey")),
  );
  assert.match(restore, /observeTicket\(key, restored\);[\s\S]*?setTicketRecord\(restored\);[\s\S]*?setGate\(false\);/);
  assert.match(
    source,
    /const handleRetryReload = \(\) => \{[\s\S]*?if \(busyRef\.current \|\| !gateRef\.current\) return;[\s\S]*?void restoreCurrentKey\(generationRef\.current\);/,
  );
});

test("late status replies cannot recreate pending evidence for a changed key or identity", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  const probe = source.slice(source.indexOf("const probe = async"), source.indexOf("void probe();"));
  assert.match(probe, /if \(cancelled \|\| generationRef\.current !== gen\) return;\s*if \(readTicketKey\(\) !== key\) return;\s*observeTicket\(key, restored\);/);
  const probeCatch = probe.slice(probe.indexOf("} catch (error) {"));
  assert.match(probeCatch, /if \(readTicketKey\(\) !== key\) return;/);
  const restore = source.slice(
    source.indexOf("const restoreCurrentKey"),
    source.indexOf("useEffect(() => {", source.indexOf("const restoreCurrentKey")),
  );
  assert.match(
    restore,
    /if \(readTicketKey\(\) !== key\) \{\s*setFlowError\("restore"\);\s*return;\s*\}\s*observeTicket\(key, restored\);/,
  );
  const restoreCatch = restore.slice(restore.indexOf("} catch (error) {"));
  assert.match(restoreCatch, /if \(readTicketKey\(\) !== key\) \{\s*setFlowError\("restore"\);\s*return;\s*\}/);
  const refresh = source.slice(source.indexOf("const handleRefresh"), source.indexOf("const handleCancel"));
  assert.match(
    refresh,
    /if \(readTicketKey\(\) !== key\) \{\s*setFlowError\("conflict"\);\s*return;\s*\}\s*if \(\s*requestIdentityOf\(updated\) !== expectedId \|\|[\s\S]*?observeTicket\(key, updated\);/,
  );
  const cancel = source.slice(source.indexOf("const handleCancel"), source.indexOf("const handleNewRequest"));
  assert.match(
    cancel,
    /if \(readTicketKey\(\) !== key\) \{\s*setFlowError\("conflict"\);\s*return;\s*\}\s*if \(\s*requestIdentityOf\(updated\) !== expectedId \|\|[\s\S]*?observeTicket\(key, updated\);/,
  );
  const submit = source.slice(source.indexOf("const handleSubmit"), source.indexOf("const handleRefresh"));
  assert.match(
    submit,
    /if \(readTicketKey\(\) !== createdKey\) \{\s*setFlowError\("missing"\);\s*return;\s*\}\s*\/\/ Pin the currently visible ticket[\s\S]*?pinnedRef\.current = \{ key: createdKey, requestIdentity: requestIdentityOf\(created\) \?\? "" \};\s*observeTicket\(createdKey, created\);/,
  );
});

test("receipt permissions display allowed only with live explicit consent, ownership, and deadlines", () => {
  const source = readFileSync(new URL("../src/support/SupportView.tsx", import.meta.url), "utf8");
  assert.match(
    source,
    /function hasLivePermissionGrant\(record: Ticket \| null, nowMs: number\): boolean \{[\s\S]*?record\.consentState !== "granted"[\s\S]*?record\.ownerId[\s\S]*?record\.expiresAt <= nowMs[\s\S]*?record\.codeExpiresAt <= nowMs/,
  );
  assert.match(source, /const liveNow = Math\.max\(permissionNow, Date\.now\(\)\);/);
  assert.match(source, /const permissionsAllowed = ticketRecord !== null && hasLivePermissionGrant\(ticketRecord, liveNow\);/);
  assert.match(source, /const allowed = permissionsAllowed && ticketRecord\.permissions\[permission\] === true;/);
  assert.doesNotMatch(source, /const allowed = ticketRecord\.permissions\[permission\];/);
  // Deadlines are watched while the receipt remains open.
  assert.match(
    source,
    /\[record\.expiresAt, record\.codeExpiresAt\][\s\S]*?window\.setTimeout\([\s\S]*?setPermissionNow\(Math\.max\(Date\.now\(\), nextDeadline\)\)/,
  );
  // Legitimate host connection status remains visible independently.
  assert.match(source, /const hostConnected = receiptMeta\?\.hostState === "connected";/);
});
