import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/PrivateRelayCheck.tsx";
import type { Problem } from "../src/lib/api.ts";
import { moduleText, type ModuleLang, type ModuleMsgKey } from "../src/lib/module-i18n.ts";
import { createTestServer } from "./vite-test-cache.ts";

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
  view = await vite.ssrLoadModule("/src/components/PrivateRelayCheck.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

function copy(key: ModuleMsgKey, lang: ModuleLang): string {
  const message = moduleText(key, lang);
  assert.ok(message?.trim(), `Missing ${lang} translation for ${key}`);
  return renderToStaticMarkup(message);
}

function renderCheck(address: string, lang: ModuleLang, web: boolean, problem?: Problem | null, saved = false) {
  const html = renderToStaticMarkup(createElement(view.PrivateRelayCheck, { address, lang, web, problem, saved }));
  const details = html.match(/^<details\b([^>]*)>\s*<summary\b[^>]*>(.*?)<\/summary>(.*?)<\/details>$/s);
  assert.ok(details, "Expected native details with summary first");
  const [, attributes, summary, body] = details;
  assert.match(attributes, /\bclass="private-relay-check"/);
  assert.doesNotMatch(attributes, /\sopen(?:[\s=]|$)/);
  assert.equal(summary, copy("privateRelay.summary", lang));
  return { html, body };
}

const recoveryChoices = ["management", "relayAuth", "version", "policy"] as const;
const symptomChoices = [
  "unknown", "offline", "signedOut", "dns", "timeout", "trust", "direct", "udpBlocked",
  ...recoveryChoices,
] as const;
const overlayChoices = ["unknown", "direct", "peerRelay", "derp"] as const;

function readOptions(markup: string) {
  return [...markup.matchAll(/<option\b([^>]*)>(.*?)<\/option>/gs)].map(([, attributes, label]) => ({
    value: attributes.match(/\bvalue="([^"]*)"/)?.[1],
    label,
    selected: /\sselected(?:[\s=]|$)/.test(attributes),
  }));
}

for (const lang of ["en", "ko"] as const) {
  test(`private relay distinguishes UDP blocking from delay and covers overlay advice in ${lang}`, () => {
    assert.notEqual(copy("privateRelay.option.udpBlocked", lang), copy("privateRelay.option.timeout", lang));
    assert.notEqual(copy("privateRelay.advice.udpBlocked", lang), copy("privateRelay.advice.timeout", lang));
    const advice = overlayChoices.map((choice) => copy(`privateRelay.overlayAdvice.${choice}`, lang));
    assert.equal(new Set(advice).size, overlayChoices.length);
  });
}

const validAddresses = [
  { address: " w6-relay.invalid.:443 ", host: "w6-relay.invalid", port: 443, kind: "name" },
  { address: "192.0.2.123:3478", host: "192.0.2.123", port: 3478, kind: "ipv4" },
  { address: "[2001:db8::154]:8443", host: "2001:db8::154", port: 8443, kind: "ipv6" },
] as const;

test("private relay recovery guidance is distinct and translated in English and Korean", () => {
  const groups: ModuleMsgKey[][] = [
    symptomChoices.map((choice) => `privateRelay.option.${choice}` as const),
    [...symptomChoices.map((choice) => `privateRelay.advice.${choice}` as const), "privateRelay.advice.literalDns"],
    validAddresses.map(({ kind }) => `privateRelay.address.${kind}` as const),
  ];

  for (const keys of groups) {
    const english = keys.map((key) => copy(key, "en"));
    const korean = keys.map((key) => copy(key, "ko"));
    assert.equal(new Set(english).size, keys.length, "Duplicate English guidance");
    assert.equal(new Set(korean).size, keys.length, "Duplicate Korean guidance");
    keys.forEach((key, index) => {
      assert.notEqual(korean[index], english[index], `Identical English and Korean copy for ${key}`);
    });
  }
});

const invalidAddresses = [
  { address: "w6-user@w6-relay.invalid:443", hidden: ["w6-user", "w6-relay.invalid"], urlParts: true },
  { address: "w6-relay.invalid/w6-path:443", hidden: ["w6-relay.invalid", "w6-path"], urlParts: true },
  { address: "w6-relay.invalid\\w6-path:443", hidden: ["w6-relay.invalid", "w6-path"], urlParts: true },
  { address: "w6-relay.invalid:443?w6-query", hidden: ["w6-relay.invalid", "w6-query"], urlParts: true },
  { address: "w6-relay.invalid:443#w6-fragment", hidden: ["w6-relay.invalid", "w6-fragment"], urlParts: true },
  { address: "[2001:db8:::154]:443", hidden: ["2001:db8:::154"] },
  { address: "192.0.2.256:443", hidden: ["192.0.2.256"] },
  { address: "192.000.2.123:443", hidden: ["192.000.2.123"] },
  { address: "w6_bad.invalid:443", hidden: ["w6_bad.invalid"] },
  { address: "", hidden: [] },
];

function invalidGuidance(lang: ModuleLang, urlParts?: boolean) {
  const keys: ModuleMsgKey[] = ["privateRelay.invalid"];
  if (urlParts) keys.push("relayGuide.urlParts");
  return keys.map((key) => `<p>${copy(key, lang)}</p>`).join("");
}

const privateDetail = "w6-account@w6-error.invalid:9443";
const observedFailures = {
  dns: { kind: "serverUnreachable", detail: `중계 DNS 조회 실패 (${privateDetail})` },
  udp: { kind: "serverUnreachable", detail: `중계 UDP/QUIC 연결 시간 초과 (${privateDetail})` },
  trust: { kind: "serverUnreachable", detail: `중계 인증서를 확인할 수 없습니다 (${privateDetail})` },
  version: { kind: "incompatible", server: 987654, client: 876543 },
  response: { kind: "serverUnreachable", detail: `중계 QUIC 연결 후 Rete 응답 시간 초과. ${privateDetail}` },
} satisfies Record<string, Problem>;
const observedKinds = ["dns", "udp", "trust", "version", "response"] as const;
const statusParagraph = /<p\b[^>]*\srole="status"[^>]*>(.*?)<\/p>/gs;

for (const lang of ["en", "ko"] as const) {
  for (const web of [true, false]) {
    const context = web ? "web" : "desktop";

    test(`private relay shows restricted network guidance in ${lang} on ${context}`, () => {
      for (const saved of [false, true]) {
        for (const address of [" tcp://w6-scheme.invalid:443 ", "HTTPS://w6-scheme.invalid:443/w6-path"]) {
          const { html, body } = renderCheck(address, lang, web, observedFailures.dns, saved);
          const guidance = ["privateRelay.invalid", "relayGuide.scheme", "relayGuide.transport"] as const;
          assert.equal(body, guidance.map((key) => `<p>${copy(key, lang)}</p>`).join(""));
          assert.ok(!html.includes("w6-scheme.invalid"));
          assert.ok(!html.includes("w6-path"));
        }

        for (const { address, host, port, kind } of [
          ...validAddresses,
          { address: "[2001:db8::155]:443", host: "2001:db8::155", port: 443, kind: "ipv6" },
        ] as const) {
          const { html, body } = renderCheck(address, lang, web, null, saved);
          assert.equal(body.includes(copy("relayGuide.port443", lang)), port === 443);
          assert.ok(body.includes(copy(`privateRelay.address.${kind}`, lang)));
          assert.ok(body.includes(copy(web ? "privateRelay.web" : "privateRelay.desktop", lang)));
          assert.ok(!body.includes(copy(web ? "privateRelay.desktop" : "privateRelay.web", lang)));
          assert.ok(!html.includes(host));
        }

        for (const { address, hidden, urlParts } of invalidAddresses) {
          const { html, body } = renderCheck(address, lang, web, null, saved);
          assert.equal(body, invalidGuidance(lang, urlParts));
          for (const fragment of hidden) assert.ok(!html.includes(fragment));
        }
      }
    });

    test(`private relay shows localized last failures with independent manual defaults in ${lang} on ${context}`, () => {
      const messages = observedKinds.map((kind) => copy(`privateRelay.observed.${kind}`, lang));
      assert.equal(new Set(messages).size, observedKinds.length);
      for (const { address, host } of validAddresses) {
        for (const [index, kind] of observedKinds.entries()) {
          const { html, body } = renderCheck(address, lang, web, observedFailures[kind]);
          const statuses = [...body.matchAll(statusParagraph)];
          assert.deepEqual(statuses.map(([, message]) => message), [messages[index]]);
          const pathsIndex = body.indexOf(copy("privateRelay.paths", lang));
          assert.ok(pathsIndex >= 0 && pathsIndex < statuses[0].index!);
          assert.ok(statuses[0].index! < body.indexOf("<label"));
          const selects = [...body.matchAll(/<select\b[^>]*>(.*?)<\/select>/gs)];
          assert.deepEqual(selects.map(([, options]) =>
            readOptions(options).filter(({ selected }) => selected).map(({ value }) => value)
          ), [["unknown"], ["unknown"]]);
          for (const fragment of [host, "w6-account", "w6-error.invalid", "9443", "987654", "876543"]) {
            assert.ok(!html.includes(fragment), `Rendered private relay data: ${fragment}`);
          }
        }
      }
    });

    test(`private relay hides missing or unknown failures and failures on invalid addresses in ${lang} on ${context}`, () => {
      for (const { address } of validAddresses) {
        for (const problem of [null, { kind: "serverUnreachable", detail: privateDetail }] as const) {
          const { html } = renderCheck(address, lang, web, problem);
          assert.doesNotMatch(html, statusParagraph);
          assert.doesNotMatch(html, /w6-account|w6-error\.invalid/);
        }
      }
      for (const { address, urlParts } of invalidAddresses) {
        const { body } = renderCheck(address, lang, web, observedFailures.dns);
        assert.doesNotMatch(body, statusParagraph);
        assert.equal(body, invalidGuidance(lang, urlParts));
      }
    });

    test(`private relay renders ${lang} ${context} guidance and defaults to unknown`, () => {
      for (const { address, host, port, kind } of validAddresses) {
        const { html, body } = renderCheck(address, lang, web);
        assert.ok(!html.includes(host), `Rendered synthetic host ${host}`);
        assert.ok(body.includes(copy(web ? "privateRelay.web" : "privateRelay.desktop", lang)));
        assert.ok(!body.includes(copy(web ? "privateRelay.desktop" : "privateRelay.web", lang)));
        assert.ok(body.includes(copy("privateRelay.paths", lang)));
        const paragraphs = [...body.matchAll(/<p\b[^>]*>(.*?)<\/p>/gs)].map(([, content]) => content);
        const portIndex = paragraphs.indexOf(`${copy("privateRelay.port", lang)} ${port}`);
        assert.ok(portIndex >= 0, "Missing relay port paragraph");
        const addressGuidance = validAddresses.map(({ kind }) => copy(`privateRelay.address.${kind}`, lang));
        const expectedGuidance = copy(`privateRelay.address.${kind}`, lang);
        assert.equal(paragraphs[portIndex + 1], expectedGuidance);
        assert.deepEqual(paragraphs.filter((paragraph) => addressGuidance.includes(paragraph)), [expectedGuidance]);

        const selects = [...body.matchAll(/<select\b[^>]*\sid="([^"]+)"[^>]*>(.*?)<\/select>/gs)];
        assert.equal(selects.length, 2);
        const [, symptomId, symptomOptions] = selects[0];
        const [, overlayId, overlayOptions] = selects[1];
        assert.notEqual(symptomId, overlayId);
        const labels = [...body.matchAll(/<label\b[^>]*\sfor="([^"]+)"[^>]*>(.*?)<\/label>/gs)];
        assert.deepEqual(labels.map(([, id, label]) => [id, label]), [
          [symptomId, copy("privateRelay.symptom", lang)],
          [overlayId, copy("privateRelay.overlayLabel", lang)],
        ]);
        assert.deepEqual(readOptions(symptomOptions), symptomChoices.map((choice) => ({
          value: choice,
          label: copy(`privateRelay.option.${choice}`, lang),
          selected: choice === "unknown",
        })));
        assert.deepEqual(readOptions(overlayOptions), overlayChoices.map((choice) => ({
          value: choice,
          label: copy(`privateRelay.overlayOption.${choice}`, lang),
          selected: choice === "unknown",
        })));
        const liveAdvice = [...body.matchAll(/<p\b[^>]*\saria-live="polite"[^>]*>(.*?)<\/p>/gs)];
        assert.deepEqual(liveAdvice.map(([, message]) => message), [
          copy("privateRelay.advice.unknown", lang),
          copy("privateRelay.overlayAdvice.unknown", lang),
        ]);
        assert.ok(body.includes(copy("privateRelay.overlayBoundary", lang)));
      }
    });

    test(`private relay shows only ${lang} address guidance for invalid ${context} inputs`, () => {
      for (const { address, hidden, urlParts } of invalidAddresses) {
        const { html, body } = renderCheck(address, lang, web);
        assert.equal(body, invalidGuidance(lang, urlParts));
        assert.doesNotMatch(body, /<(?:select|option|input|button)\b/);
        for (const fragment of hidden) {
          assert.ok(!html.includes(fragment), `Rendered synthetic address fragment ${fragment}`);
        }
      }
    });
  }
}
