import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/QualityDiagnostics.tsx";
import type * as I18n from "../src/lib/i18n.ts";
import { createTestServer } from "./vite-test-cache.ts";

type Evidence = ComponentProps<typeof View.QualityDiagnostics>["evidence"];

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
  view = await vite.ssrLoadModule("/src/components/QualityDiagnostics.tsx") as typeof View;
  i18n = await vite.ssrLoadModule("/src/lib/i18n.ts") as typeof I18n;
});

after(async () => {
  await vite?.close();
});

function render(overrides: Partial<Evidence> = {}, codec: "av1" | "h265" = "av1"): string {
  return renderToStaticMarkup(createElement(view.QualityDiagnostics, {
    settings: { codec, fps: 60 },
    decoders: ["av1", "av1High"],
    evidence: {
      encoderCodec: "h264",
      requestedCodec: "h265",
      hostCodecs: undefined,
      requestedFps: 30,
      receivedFps: 0,
      presentedFps: null,
      videoMode: "active",
      ...overrides,
    },
  }));
}

function codecRow(html: string, label: string): string {
  const row = html.matchAll(/<li data-testid="quality-codec-row"><strong>(.*?)<\/strong>(.*?)<\/li>/gs);
  for (const [, name, body] of row) {
    if (name === label) return body;
  }
  assert.fail(`Missing codec row for ${label}`);
}

for (const lang of ["en", "ko"] as const) {
  test(`quality diagnostics render closed disclosure with independent evidence in ${lang}`, () => {
    i18n.setLang(lang);
    const html = render();
    assert.match(html, /<details class="quality-diagnostics" data-testid="quality-diagnostics"><summary>/);
    assert.ok(html.includes(lang === "ko" ? "세션 화질 진단" : "Session quality diagnostics"));
    assert.match(html, /<dd>AV1<\/dd>.*<dd>H\.265 \/ HEVC<\/dd>.*<dd>H\.264<\/dd>/s);
    assert.equal([...html.matchAll(/data-testid="quality-codec-row"/g)].length, 5);
    const comparisonTitle = lang === "ko" ? "코덱 프로필 비교" : "Compare codec profiles";
    assert.match(html, new RegExp(`aria-expanded="false"[^>]*>${comparisonTitle}</button>`));
    assert.ok(codecRow(html, "AV1 4:4:4").includes(i18n.t("quality.diagnostics.unreported")));
    assert.ok(codecRow(html, "AV1 4:4:4").includes(i18n.t("quality.diagnostics.unavailable")));
    assert.ok(codecRow(html, "AV1").includes(i18n.t("quality.diagnostics.available")));

    const fallback = render({ selectedCodec: "av1", hostCodecs: ["h265", "h264"] }, "h265");
    assert.match(fallback, /<dd>AV1<\/dd>.*<dd>H\.265 \/ HEVC<\/dd>.*<dd>H\.264<\/dd>/s);

    const emptyHost = codecRow(render({ hostCodecs: [] }), "H.264");
    assert.ok(emptyHost.includes(i18n.t("quality.noEncoder")));
    assert.ok(emptyHost.includes(i18n.t("quality.diagnostics.unsupported")));
    assert.ok(!emptyHost.includes(i18n.t("quality.diagnostics.unreported")));

    assert.ok(html.includes('data-testid="quality-fps-target">60 FPS</dd>'));
    assert.ok(html.includes('data-testid="quality-fps-requested">30 FPS</dd>'));
    assert.ok(html.includes('data-testid="quality-fps-received">0 FPS</dd>'));
    assert.ok(html.includes(`data-testid="quality-fps-presented">${i18n.t("quality.diagnostics.unknown")}</dd>`));
  });
}

test("quality diagnostics distinguish paused and background video", () => {
  i18n.setLang("en");
  const background = render({ videoMode: "background", presentedFps: 24 });
  assert.match(background, /Video in background/);
  assert.match(background, /data-testid="quality-fps-presented">Unknown</);
  const paused = render({ videoMode: "paused", presentedFps: 24 });
  assert.match(paused, /Video paused/);
  for (const metric of ["requested", "received", "presented"]) {
    assert.ok(paused.includes(`data-testid="quality-fps-${metric}">Unknown</dd>`));
  }
});
