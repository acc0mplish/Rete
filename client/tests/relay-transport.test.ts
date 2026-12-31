import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Plugin } from "vite";
import type { Problem } from "../src/lib/api.ts";
import { moduleText } from "../src/lib/module-i18n.ts";
import { createTestServer } from "./vite-test-cache.ts";

const detail = "전송 방식이 포함된 중계 주소는 지원하지 않습니다. TCP 443 전용 모드는 호환성 검토 전까지 사용할 수 없습니다. UDP가 허용된 환경에서 중계 주소를 호스트:포트 형식으로 입력하세요.";
const transportProblem = { kind: "failed", detail } as const;
const messagesApiId = "\0relay-transport-messages-api";
const messagesApiFixture: Plugin = {
  name: "fixture-relay-transport-messages-api",
  enforce: "pre",
  resolveId(source, importer) {
    if (source === "./api" && importer?.endsWith("/src/lib/messages.ts")) {
      return messagesApiId;
    }
    return null;
  },
  load(id) {
    if (id !== messagesApiId) return null;
    return `
      export function toProblem() {
        throw new Error("Unexpected toProblem call in relay transport fixture");
      }
    `;
  },
};

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let diagnostics: typeof import("../src/lib/relay-diagnostics.ts");
let i18n: typeof import("../src/lib/i18n.ts");
let messages: typeof import("../src/lib/messages.ts");
let view: typeof import("../src/components/RelayDiagnostics.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [messagesApiFixture, react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/RelayDiagnostics.tsx") as typeof view;
  diagnostics = await vite.ssrLoadModule("/src/lib/relay-diagnostics.ts") as typeof diagnostics;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof i18n;
  messages = await vite.ssrLoadModule("/src/lib/messages.ts") as typeof messages;
});

after(async () => {
  await vite?.close();
});

test("transport fixture matches the native scheme rejection exactly", () => {
  const rust = readFileSync(new URL("../../crates/rete-link/src/net.rs", import.meta.url), "utf8");
  const nativeDetail = "전송 방식이 포함된 중계 주소는 지원하지 않습니다. TCP 443 전용 모드는 tcp443://호스트:443 형식으로 입력하세요. UDP가 허용된 환경에서 중계 주소를 호스트:포트 형식으로 입력하세요.";
  const guidance = rust.match(/^const UNSUPPORTED_SCHEME_GUIDANCE: &str = "(.*)";$/m);
  assert.equal(guidance?.[1], nativeDetail, "native unsupported scheme guidance differs from the client fixture");

  const source = rust.split("\n").map((line) => line.trim()).join("\n");
  const parseStart = source.indexOf("fn parse(server: &str) -> std::result::Result<Self, String> {");
  const parseEnd = source.indexOf("fn address<'a>(self, server: &'a str) -> &'a str {");
  assert.ok(parseStart >= 0 && parseEnd > parseStart, "Transport::parse not found in native source");
  const parse = source.slice(parseStart, parseEnd);
  assert.ok(parse.includes("server.strip_prefix(TCP443_PREFIX)"), "Transport::parse lost explicit tcp443 support");
  assert.ok(
    parse.includes([
      'if server.contains("://") {',
      "return Err(UNSUPPORTED_SCHEME_GUIDANCE.to_string());",
      "}",
    ].join("\n")),
    "Transport::parse no longer rejects unsupported schemes with UNSUPPORTED_SCHEME_GUIDANCE",
  );
  assert.equal(
    diagnostics.relayDiagnosis({ kind: "failed", detail: nativeDetail }),
    "transport",
  );
});

test("only the exact failed detail receives transport guidance and leaves no relay failure", () => {
  assert.equal(diagnostics.relayDiagnosis(transportProblem), "transport");
  assert.equal(diagnostics.lastRelayFailure(transportProblem), null);
  for (const otherDetail of [`outer error: ${detail}`, `${detail} extra`, `${detail} `, "Other failure"]) {
    const problem = { kind: "failed", detail: otherDetail } as const;
    assert.equal(diagnostics.relayDiagnosis(problem), null, otherDetail);
    assert.equal(diagnostics.lastRelayFailure(problem), null, otherDetail);
  }
  const unreachable = { kind: "serverUnreachable", detail } as const;
  assert.equal(diagnostics.relayDiagnosis(unreachable), "unknown");
  assert.equal(diagnostics.lastRelayFailure(unreachable), null);
});

test("problemText switches the same transport error between Korean and English in both relay views", () => {
  const previousLang = i18n.getLang();
  try {
    const localized = (["ko", "en", "ko"] as const).map((lang) => {
      i18n.setLang(lang);
      const guidance = messages.problemText(transportProblem);
      const fallback = i18n.t("problem.failed", { detail });
      assert.notEqual(guidance, fallback);
      assert.ok(!guidance.includes(detail));
      for (const fragment of ["host:port", "[IPv6]:port", "UDP", "QUIC", "TCP", "443"]) {
        assert.ok(guidance.includes(fragment), `Missing ${fragment} in ${lang} transport guidance`);
      }
      if (lang === "ko") assert.match(guidance, /[가-힣]/u);
      else assert.doesNotMatch(guidance, /[가-힣]/u);

      for (const web of [false, true]) {
        const html = renderToStaticMarkup(createElement(view.RelayDiagnostics, {
          problem: transportProblem, lang, web,
        }));
        const context = web ? "relayGuide.web" : "relayGuide.desktop";
        const otherContext = web ? "relayGuide.desktop" : "relayGuide.web";
        assert.ok(html.includes(`<p>${renderToStaticMarkup(guidance)}</p>`), `${lang}, web=${web}`);
        assert.ok(html.includes(renderToStaticMarkup(moduleText(context, lang))));
        assert.ok(!html.includes(renderToStaticMarkup(moduleText(otherContext, lang))));
        assert.equal(renderToStaticMarkup(createElement(view.RelayDiagnostics, {
          problem: { kind: "failed", detail: `${detail} extra` }, lang, web,
        })), "");
      }

      for (const otherDetail of [`${detail} extra`, `outer error: ${detail}`, "Other failure"]) {
        assert.equal(
          messages.problemText({ kind: "failed", detail: otherDetail }),
          i18n.t("problem.failed", { detail: otherDetail }),
        );
      }
      const existingProblems: Problem[] = [
        { kind: "serverUnreachable", detail },
        { kind: "incompatible", server: 1, client: 2 },
        { kind: "certMismatch" },
      ];
      for (const problem of existingProblems) {
        const { kind, ...params } = problem;
        assert.equal(messages.problemText(problem), i18n.t(`problem.${kind}`, params));
      }
      return guidance;
    });
    assert.notEqual(localized[0], localized[1]);
    assert.equal(localized[0], localized[2]);
  } finally {
    i18n.setLang(previousLang);
  }
});

test("native transport rejection is address evidence only", () => {
  assert.deepEqual(diagnostics.connectionReadiness({
    privateOnly: true, webLogin: "ready", relay: { problem: transportProblem, outcome: "ready" },
  }), {
    policy: "private-only", webLogin: "ready", relayUdp: "unknown",
    relayAddress: "unsupported-transport", direct: "unknown",
  });
});
