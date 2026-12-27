import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/QualityComparison.tsx";
import type * as I18n from "../src/lib/i18n.ts";
import { createTestServer } from "./vite-test-cache.ts";

type Props = ComponentProps<typeof View.QualityComparison>;

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;
let i18n: typeof I18n;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/QualityComparison.tsx") as typeof View;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof I18n;
});

after(async () => {
  await vite?.close();
});

const current: Props["current"] = {
  maxShort: 1080, fps: 30, bitrateKbps: 3500, adaptive: true, codec: "av1",
};
const preview: Props["current"] = {
  maxShort: 1440, fps: 24, bitrateKbps: 6000, adaptive: true, codec: "av1",
};
const original: Props["current"] = {
  maxShort: 0, fps: 60, bitrateKbps: 12000, adaptive: false, codec: "av1",
};
const evidence: Props["evidence"] = {
  requestedCodec: "av1",
  requestedFps: 30,
  receivedFps: 0,
  presentedFps: null,
  encoderCodec: "h264",
  hostCodecs: undefined,
  videoMode: "active",
};

function render(overrides: Partial<Props> = {}) {
  return renderToStaticMarkup(createElement(view.QualityComparison, {
    current, preview, original, evidence, kbps: 850, ...overrides,
  }));
}

for (const lang of ["en", "ko"] as const) {
  test(`quality comparison separates settings and reports in ${lang}`, () => {
    i18n.setLang(lang);
    const { t } = i18n;
    const html = render();
    assert.ok(html.includes('data-testid="quality-comparison"'));
    assert.doesNotMatch(html, /quality\.compare\./);
    const cards = [...html.matchAll(/<strong>(.*?)<\/strong><dl[^>]*>(.*?)<\/dl>/gs)];
    assert.deepEqual(cards.map(([, heading]) => heading), [
      t("quality.compare.current"), t("quality.compare.preview"), t("quality.compare.original"),
    ]);
    const expected = [
      ["1080p", "30 FPS", "3500 kbps", t("quality.compare.adaptiveOn"), "AV1"],
      ["1440p", "24 FPS", "6000 kbps", t("quality.compare.adaptiveOn"), "AV1"],
      [t("quality.native"), "60 FPS", "12000 kbps", t("quality.compare.adaptiveOff"), "AV1"],
    ];
    assert.deepEqual(cards.map(([, , body]) =>
      [...body.matchAll(/<dd>(.*?)<\/dd>/g)].map(([, value]) => value)), expected);
    assert.ok(html.includes(`<dt>${t("quality.compare.received")}</dt><dd>850 kbps</dd>`));
    assert.ok(html.includes(`<dt>${t("quality.compare.encoder")}</dt><dd>H.264</dd>`));
    assert.ok(html.includes(t("quality.compare.limitNote")));
  });
}

test("quality comparison omits absent settings and marks unavailable reports", () => {
  i18n.setLang("en");
  const { t } = i18n;
  for (const overrides of [
    { evidence: { ...evidence, receivedFps: null } },
    { evidence: { ...evidence, receivedFps: -1 } },
    { evidence: { ...evidence, receivedFps: NaN } },
    { evidence: { ...evidence, videoMode: "paused" } } as const,
    { kbps: -1 },
    { kbps: Infinity },
  ]) {
    const html = render({ preview: null, original: null, ...overrides });
    assert.equal([...html.matchAll(/<strong>/g)].length, 1);
    assert.ok(html.includes(`<dt>${t("quality.compare.received")}</dt><dd>${t("quality.compare.unknown")}</dd>`));
    assert.ok(html.includes(`<dt>${t("quality.compare.encoder")}</dt><dd>H.264</dd>`));
  }

  const html = render({ kbps: 0, evidence: { ...evidence, videoMode: "background", encoderCodec: null } });
  assert.ok(html.includes(`<dt>${t("quality.compare.received")}</dt><dd>0 kbps</dd>`));
  assert.ok(html.includes(`<dt>${t("quality.compare.encoder")}</dt><dd>${t("quality.compare.unknown")}</dd>`));
});
