import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/RelayDiagnostics.tsx";
import type { Problem } from "../src/lib/api.ts";
import { moduleText, type ModuleLang, type ModuleMsgKey } from "../src/lib/module-i18n.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/RelayDiagnostics.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

function copy(key: ModuleMsgKey, lang: ModuleLang): string {
  const message = moduleText(key, lang);
  assert.ok(message, `Missing ${lang} translation for ${key}`);
  return renderToStaticMarkup(message);
}

function renderDiagnosis(problem: Problem | null | undefined, lang: ModuleLang, web: boolean): string {
  return renderToStaticMarkup(createElement(view.RelayDiagnostics, { problem, lang, web }));
}

const rawDetail = "private-relay.invalid:3478";
const diagnostics: { problem: Problem; key: ModuleMsgKey }[] = [
  { problem: { kind: "serverUnreachable", detail: `중계 DNS 조회 실패 (${rawDetail}).` }, key: "relayGuide.dns" },
  { problem: { kind: "serverUnreachable", detail: `중계 UDP/QUIC 연결 시간 초과 (${rawDetail}).` }, key: "relayGuide.udp" },
  { problem: { kind: "serverUnreachable", detail: `중계 QUIC/TLS 보안 연결 실패. ${rawDetail}` }, key: "relayGuide.trust" },
  { problem: { kind: "certMismatch" }, key: "relayGuide.trust" },
  { problem: { kind: "incompatible", server: 1, client: 2 }, key: "relayGuide.version" },
  { problem: { kind: "serverUnreachable", detail: `중계 QUIC 연결 후 Rete 응답 시간 초과. ${rawDetail}` }, key: "relayGuide.response" },
  { problem: { kind: "serverUnreachable", detail: rawDetail }, key: "relayGuide.unknown" },
  { problem: { kind: "serverLost", detail: rawDetail }, key: "relayGuide.lost" },
];

for (const lang of ["en", "ko"] as const) {
  test(`relay diagnostics show ${lang} guidance in native details with context-specific copy`, () => {
    for (const { problem, key } of diagnostics) {
      for (const web of [false, true]) {
        const html = renderDiagnosis(problem, lang, web);
        const details = html.match(/<details\b[^>]*>\s*<summary\b([^>]*)>(.*?)<\/summary>(.*?)<\/details>/s);
        assert.ok(details, `Missing details/summary for ${key}`);
        const [, summaryAttributes, summary, body] = details;
        assert.doesNotMatch(summaryAttributes, /\btabindex="-1"/i);
        assert.ok(summary.includes(copy("relayGuide.summary", lang)));
        assert.ok(body.includes(copy(key, lang)), `Missing ${key}`);
        assert.ok(body.includes(copy(web ? "relayGuide.web" : "relayGuide.desktop", lang)));
        assert.ok(!body.includes(copy(web ? "relayGuide.desktop" : "relayGuide.web", lang)));
        assert.ok(!html.includes(rawDetail));
      }
    }
  });

  test(`relay diagnostics hide absent and unrelated problems in ${lang}`, () => {
    for (const problem of [null, undefined, { kind: "serverTimeout" }, { kind: "notConnected" }] as const) {
      assert.equal(renderDiagnosis(problem, lang, false), "");
    }
  });

  test(`relay draft hints follow address changes in ${lang}`, () => {
    const renderDraft = (address: string) =>
      renderToStaticMarkup(createElement(view.RelayDraftHint, { address, lang }));
    const scheme = copy("relayGuide.scheme", lang);
    const urlParts = copy("relayGuide.urlParts", lang);
    const port443 = copy("relayGuide.port443", lang);
    const pastedAddress = "draft-user:draft-secret@draft-relay.invalid:443/draft-path?draft-query#draft-fragment";

    assert.equal(renderDraft(""), "");
    for (const [address, expected] of [
      [`https://${pastedAddress}`, scheme],
      [pastedAddress, urlParts],
      ["draft-relay.invalid:443", port443],
    ]) {
      const html = renderDraft(address);
      assert.ok(html.includes(expected));
      assert.doesNotMatch(html, /data-relay-reason="controller-unsupported"/);
      for (const other of [scheme, urlParts, port443]) {
        if (other !== expected) assert.ok(!html.includes(other));
      }
      for (const rawPart of ["draft-user", "draft-secret", "draft-relay.invalid", "draft-path", "draft-query", "draft-fragment"]) {
        assert.ok(!html.includes(rawPart));
      }
    }
    assert.doesNotMatch(renderDraft(":443"), /data-relay-reason="controller-unsupported"/);
    assert.equal(renderDraft("draft-relay.invalid:3478"), "");
  });
}

test("TCP-only drafts retain scheme guidance and show a localized controller limitation", () => {
  const renderDraft = (address: string, lang: ModuleLang) =>
    renderToStaticMarkup(createElement(view.RelayDraftHint, { address, lang }));
  const reason = /<([a-z][\w-]*)\b[^>]*\bdata-relay-reason="controller-unsupported"[^>]*>(.*?)<\/\1>/gs;

  for (const address of ["tcp://draft-relay.invalid:443", " \tTcP://draft-relay.invalid:443"]) {
    const messages = (["en", "ko"] as const).map((lang) => {
      const html = renderDraft(address, lang);
      const nodes = [...html.matchAll(reason)];
      assert.equal(nodes.length, 1, lang);
      assert.ok(html.replace(nodes[0][0], "").includes(copy("relayGuide.scheme", lang)));
      assert.ok(!html.includes("draft-relay.invalid"));
      return nodes[0][2].replace(/<[^>]*>/g, "");
    });
    const [en, ko] = messages;
    for (const term of [/\bthis version\b|\bcurrent\b/i, /controller/i, /TCP-only/i, /host/i, /private relay/i]) {
      assert.match(en, term);
    }
    assert.match(en, /does not support|lacks|unsupported|cannot|doesn(?:'|&#x27;)t support/i);
    assert.match(en, /need|requir|must/i);
    assert.match(ko, /TCP/);
    assert.match(ko, /[가-힣]/);
    assert.notEqual(ko, en);
  }
});

test("opt-in diagnostics render fixed localized compatibility reasons and preserve the original guide", () => {
  const problem = { kind: "incompatible", server: 1, client: 2 } as const;
  const markup = (lang: ModuleLang) => renderToStaticMarkup(createElement(view.RelayDiagnostics, {
    problem, lang, web: true,
    compatibility: { tcpOnlyRequested: true, routeScope: "public", server: "unsupported", trust: "expired" },
  }));
  const en = markup("en");
  const ko = markup("ko");
  for (const [lang, html] of [["en", en], ["ko", ko]] as const) {
    assert.ok(html.includes(copy("relayGuide.version", lang)));
    assert.ok(html.includes(copy("relayGuide.web", lang)));
    assert.match(html, /data-relay-compatibility="denied"/);
    for (const reason of ["policy-denied", "server-unsupported", "version-incompatible", "trust-expired"]) {
      assert.match(html, new RegExp(`data-relay-reason="${reason}"`));
    }
  }
  assert.match(en, />Relay trust has expired\.</);
  assert.doesNotMatch(ko, />Relay trust has expired\.</);
  assert.equal(renderToStaticMarkup(createElement(view.RelayDiagnostics, {
    problem: null, lang: "en", web: false, compatibility: { tcpOnlyRequested: false },
  })), "");
});
