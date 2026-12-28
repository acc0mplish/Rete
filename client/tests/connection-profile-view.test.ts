import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { build } from "vite";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/ConnectionProfile.tsx";
import type { QualitySettings, SavedDevice } from "../src/lib/api.ts";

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
  view = await vite.ssrLoadModule("/src/components/ConnectionProfile.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

const quality: QualitySettings = { codec: "h264", fps: 90, maxShort: 1440, bitrateKbps: 15000, adaptive: false };
const saved: SavedDevice = {
  server: "relay.example", code: "123456", name: "Test device", os: "", alias: null, resume: null, hostKey: null, lastUsed: 0, quality,
};

test("profiles require a controller build and both applicable modules", () => {
  const cases: {
    profile: Parameters<typeof View.profilesRegistered>[1];
    excluded: Parameters<typeof View.profilesRegistered>[2];
    web: boolean;
    desktop: boolean;
  }[] = [
    { profile: "full", excluded: [], web: true, desktop: true },
    { profile: "controller", excluded: [], web: true, desktop: true },
    { profile: "agent", excluded: [], web: false, desktop: false },
    { profile: "web-console", excluded: [], web: false, desktop: false },
    { profile: "full", excluded: ["core.controller"], web: false, desktop: false },
    { profile: "full", excluded: ["console.web"], web: false, desktop: true },
    { profile: "controller", excluded: ["core.ui-shell"], web: true, desktop: false },
    { profile: "controller", excluded: ["console.web", "core.ui-shell"], web: false, desktop: false },
  ];
  for (const { profile, excluded, web, desktop } of cases) {
    assert.equal(view.profilesRegistered("web", profile, excluded), web, `web: ${profile} / ${excluded}`);
    assert.equal(view.profilesRegistered("desktop", profile, excluded), desktop, `desktop: ${profile} / ${excluded}`);
  }
});

test("registered platforms resolve saved quality only for the exact relay and code", () => {
  const otherQuality: QualitySettings = { ...quality, fps: 60, bitrateKbps: 8000 };
  const otherDevice = { ...saved, code: "111111", quality: otherQuality };
  const otherRelay = { ...saved, server: "second.example", quality: { ...otherQuality, fps: 120 } };
  const resolve = (server: string, code: string) =>
    view.desktopConnectionProfile([otherDevice, otherRelay, saved], server, code, "balanced", ["h264", "av1"], true);

  assert.deepEqual(resolve(saved.server, saved.code), { source: "device", quality, stale: false });
  assert.deepEqual(resolve(otherDevice.server, otherDevice.code), { source: "device", quality: otherQuality, stale: false });
  assert.deepEqual(resolve(otherRelay.server, otherRelay.code), { source: "device", quality: otherRelay.quality, stale: false });
  assert.equal(resolve("other.example", saved.code)?.source, "global");
  assert.equal(resolve(saved.server, "654321")?.source, "global");
});

test("next connection uses freshly saved quality and rejects unsupported initial codecs", () => {
  const resolve = (devices: SavedDevice[], useSaved: boolean) =>
    view.desktopConnectionProfile(devices, saved.server, saved.code, "balanced", ["h264", "av1High"], useSaved);

  const override = resolve([saved], false);
  assert.equal(override?.source, "global");
  assert.equal(override.quality.fps, 30);
  const updated = { ...saved, quality: override.quality };
  assert.deepEqual(resolve([updated], true), { source: "device", quality: override.quality, stale: false });
  const high = { ...saved, quality: { ...quality, codec: "av1High" as const } };
  assert.deepEqual(resolve([high], true), { source: "global", quality: override.quality, stale: true });
  const obsolete = { ...saved, quality: { ...quality, fps: 25 } };
  assert.deepEqual(resolve([obsolete], true), { source: "global", quality: override.quality, stale: true });
  assert.deepEqual(resolve([obsolete], false), override);
  assert.equal(view.desktopConnectionProfile([high], saved.server, saved.code, "balanced", ["av1High"], true), null);
});

test("verified policy wins over saved quality and a selected global preset without reading devices", () => {
  const expected: QualitySettings = { ...quality, fps: 60, bitrateKbps: 9000 };
  const policy = Object.freeze({ ...expected });
  const storedQuality = Object.freeze({ ...quality });
  const devices = Object.freeze([Object.freeze({ ...saved, quality: storedQuality })]);
  const unreadableDevices = new Proxy(devices, {
    get() { assert.fail("Verified policy must not read saved devices"); },
  });
  const resolve = (list: readonly SavedDevice[], useSaved: boolean, verifiedPolicy?: QualitySettings | null) =>
    view.desktopConnectionProfile(list, saved.server, saved.code, "balanced", ["h264"], useSaved, verifiedPolicy);

  for (const useSaved of [true, false]) {
    const baseline = resolve(devices, useSaved);
    assert.equal(baseline?.source, useSaved ? "device" : "global");
    assert.deepEqual(resolve(devices, useSaved, null), baseline);
    assert.deepEqual(resolve(unreadableDevices, useSaved, policy), { source: "policy", quality: expected, stale: false });
    assert.equal(resolve(unreadableDevices, useSaved, { ...policy, fps: 25 }), null);
    assert.equal(resolve(unreadableDevices, useSaved, { ...policy, codec: "av1" }), null);
  }
  assert.deepEqual(policy, expected);
  assert.deepEqual(devices, [saved]);
});

test("SSR shows effective quality, override guidance, fallback, and blocking in both locales", () => {
  const device = view.desktopConnectionProfile([saved], saved.server, saved.code, "balanced", ["h264"], true);
  const global = view.desktopConnectionProfile([saved], saved.server, saved.code, "balanced", ["h264"], false);
  assert.ok(global);

  for (const lang of ["en", "ko"] as const) {
    const render = (profile: View.ProfileResolution) => renderToStaticMarkup(createElement(view.ConnectionProfile, {
      profile, lang, canRestore: true, onUseSaved: () => {},
    }));
    const adaptiveOn = lang === "en" ? /Adaptive on/ : /적응형 켜짐/;
    const adaptiveOff = lang === "en" ? /Adaptive off/ : /적응형 꺼짐/;
    const deviceHtml = render(device);
    assert.match(deviceHtml, lang === "en" ? /<strong>Saved device quality<\/strong>/ : /<strong>기기 저장 품질<\/strong>/);
    assert.match(deviceHtml, /90 fps · 1440p · 15000 kbps · H\.264/);
    assert.match(deviceHtml, adaptiveOff);
    assert.doesNotMatch(deviceHtml, adaptiveOn);
    assert.match(deviceHtml, lang === "en" ? /Use global preset/ : /전역 프리셋 사용/);
    assert.doesNotMatch(deviceHtml, /30 fps/);
    const override = render(global);
    assert.match(override, lang === "en" ? /<strong>Global preset<\/strong>/ : /<strong>전역 프리셋<\/strong>/);
    assert.match(override, /30 fps · 1080p · 4000 kbps · H\.264/);
    assert.match(override, adaptiveOn);
    assert.doesNotMatch(override, adaptiveOff);
    assert.match(override, lang === "en" ? /may replace saved quality/ : /저장 품질이 바뀔 수 있습니다/);
    const policy = render(view.desktopConnectionProfile([saved], saved.server, saved.code, "balanced", ["h264"], false, quality));
    assert.match(policy, lang === "en" ? /<strong>Organization policy quality<\/strong>/ : /<strong>조직 정책 품질<\/strong>/);
    assert.match(policy, lang === "en" ? /takes precedence over.*(?:device.*global|global.*device)/i : /(?:기기.*전역|전역.*기기).*우선/);
    assert.doesNotMatch(policy, /<button\b/);
    assert.match(policy, adaptiveOff);
    assert.doesNotMatch(policy, adaptiveOn);
    const stale = render({ ...global, stale: true });
    assert.match(stale, lang === "en" ? /Saved quality is unavailable/ : /저장 품질을 사용할 수 없어/);
    assert.match(stale, adaptiveOn);
    const blocked = render(null);
    assert.match(blocked, /role="alert"/);
    assert.doesNotMatch(blocked, /role="status"/);
    assert.doesNotMatch(blocked, /Adaptive (?:on|off)|적응형 (?:켜짐|꺼짐)/);
  }
});

test("OFF strips profile hooks, resolver and copy from both connection views", async () => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  for (const enabled of [true, false]) {
    const result = await build({
      root,
      configFile: false,
      envFile: false,
      logLevel: "silent",
      define: { "import.meta.env.VITE_RETE_PROFILES": JSON.stringify(enabled ? "1" : "0") },
      build: {
        write: false,
        minify: false,
        lib: {
          entry: ["src/components/ConnectCard.tsx", "src/components/DeviceList.tsx"],
          formats: ["es"],
        },
        rollupOptions: {
          external: (id, importer) => !!importer && !id.startsWith(root) &&
            !["./ConnectionProfile", "../lib/connection-profile"].includes(id),
        },
      },
    });
    const code = [result].flat().flatMap((buildResult) => {
      assert.ok("output" in buildResult, "Expected build output, received a watcher");
      return buildResult.output.map((item) => item.type === "chunk" ? item.code : "");
    }).join("\n");
    for (const marker of ["useProfileChoice", "globalTarget", "resolveQuality", "Saved device quality", "전역 프리셋 사용"]) {
      assert.equal(code.includes(marker), enabled, marker);
    }
  }
});
