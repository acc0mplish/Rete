import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/ViewerFitControls.tsx";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    plugins: [
      react(),
      {
        name: "viewer-fit-view-i18n-ssr",
        enforce: "pre",
        transform(code, id, options) {
          if (!options?.ssr || !id.endsWith("/src/lib/i18n.ts")) return;
          return code.replaceAll(
            "useSyncExternalStore(subscribe, getLang)",
            "useSyncExternalStore(subscribe, getLang, getLang)",
          );
        },
      },
    ],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/ViewerFitControls.tsx") as typeof View;
});
after(async () => { await vite?.close(); });

type Lang = "en" | "ko";
type FitState = "idle" | "applied" | "restored" | "conflict";
type Size = { width: number; height: number; percent: number };
type Session = Parameters<typeof View.ViewerFitControls>[0]["s"];
type DisplayState = NonNullable<Session["virtualDisplay"]>["state"];
type LayoutMonitors = NonNullable<Session["virtualLayout"]>["monitors"];

const activeMonitors: LayoutMonitors = [
  { position: "right", settings: { width: 1920, height: 1080, scale: 100, follow: false } },
];

const plan = Object.freeze({
  width: 1200, height: 675, percent: 63,
  sourceWidth: 1920, sourceHeight: 1080, scale: 100,
  frameWidth: 1920, frameHeight: 1080, revision: 0,
});
const context = Object.freeze({
  sid: 7, connection: 0, display: "primary", width: 800, height: 600, dpr: 1.5,
  sourceWidth: 1920, sourceHeight: 1080, scale: 100,
  frameWidth: 1920, frameHeight: 1080, revision: 0,
  mode: "fit", zoom: 1,
});

function makeSession(options: {
  canFitViewer: boolean; state: FitState; ticket: boolean; size: Size | null;
  displayState?: DisplayState; layoutState?: DisplayState;
  monitors?: LayoutMonitors;
}) {
  const calls: string[] = [];
  const s = {
    sid: 7, state: "live", mode: "desktop", foreground: true, extension: null, displays: [],
    hostPlatform: "windows", scaleMode: "fit", zoom: 1, viewerFitContext: context,
    virtualLayout: options.layoutState === undefined ? null : {
      state: options.layoutState, monitors: options.monitors ?? [], actual: [],
    },
    virtualDisplay: {
      width: 1920, height: 1080, scale: 100, state: options.displayState ?? "ready",
      settings: { width: 1920, height: 1080, scale: 100, follow: false },
    },
    get canFitViewer() { return options.canFitViewer; },
    get viewerFitState() { return options.state; },
    get viewerFitTicket() { return options.ticket ? plan : null; },
    get viewerFitSize() { return options.size; },
    viewerFitPlan() { calls.push("viewerFitPlan"); return plan; },
    cancelViewerFit() { calls.push("cancelViewerFit"); },
    applyViewerFit() { calls.push("applyViewerFit"); return false; },
    undoViewerFit() { calls.push("undoViewerFit"); return false; },
    setScaleMode() { calls.push("setScaleMode"); },
    configureVirtualDisplay() { calls.push("configureVirtualDisplay"); },
    configureVirtualLayout() { calls.push("configureVirtualLayout"); },
    subscribe() { return () => {}; },
    getVersion() { return 0; },
    version: 0,
  };
  return { s: s as unknown as Session, calls };
}

function buttonInfo(html: string, id: string) {
  const match = html.match(
    new RegExp(`<button\\b([^>]*\\bdata-testid="${id}"[^>]*)>([\\s\\S]*?)</button>`, "i"),
  );
  if (!match) return null;
  const [, attrs, inner] = match;
  const label = inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
    || attrs.match(/\baria-label="([^"]*)"/)?.[1] || "";
  return {
    label,
    type: attrs.match(/\btype="([^"]*)"/)?.[1] ?? null,
    disabled: /\sdisabled(?=[\s=/>])/.test(attrs),
  };
}

function statusText(html: string, id = "viewer-fit-status"): string | null {
  const start = html.search(new RegExp(`<[^>]*\\bdata-testid="${id}"[^>]*>`));
  if (start < 0) return null;
  const open = html.slice(start).match(/^<([a-z0-9]+)\b[^>]*>/i);
  if (!open) return null;
  const from = start + open[0].length;
  const close = html.indexOf(`</${open[1]}>`, from);
  return html.slice(from, close < 0 ? undefined : close)
    .replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

const size = { width: 1200, height: 675, percent: 63 };
const scenarios = [
  { name: "active", canFitViewer: true, state: "idle", ticket: false, size },
  { name: "disabled", canFitViewer: false, state: "idle", ticket: false, size: null },
  { name: "applied", canFitViewer: true, state: "applied", ticket: true, size },
  { name: "restored", canFitViewer: true, state: "restored", ticket: false, size: null },
  { name: "conflict", canFitViewer: true, state: "conflict", ticket: false, size: null },
] as const;
const requiredStatus = new Set(["disabled", "applied", "restored", "conflict"]);
const languages: Lang[] = ["en", "ko"];

test("ViewerFitControls renders localized idle, disabled, applied, restored and conflict states without SSR activation", () => {
  const markup: Record<Lang, Record<string, string>> = { en: {}, ko: {} };
  const statuses: Record<Lang, Record<string, string>> = { en: {}, ko: {} };
  for (const lang of languages) {
    for (const scenario of scenarios) {
      const { s, calls } = makeSession(scenario);
      const html = renderToStaticMarkup(createElement(view.ViewerFitControls, { s, lang }));
      markup[lang][scenario.name] = html;
      assert.deepEqual(calls, [], `${lang}/${scenario.name}: SSR rendering must not issue a preview or command`);
      assert.equal(s.canFitViewer, scenario.canFitViewer);
      assert.equal(s.viewerFitState, scenario.state);
      assert.equal(s.viewerFitTicket, scenario.ticket ? plan : null);
      for (const [, attrs] of html.matchAll(/<button\b([^>]*)>/gi)) {
        assert.match(attrs, /\btype="button"/, `${lang}/${scenario.name}: every button must be type=button`);
        assert.doesNotMatch(attrs, /\btype="submit"/, `${lang}/${scenario.name}: must not submit the settings form`);
      }
      const preview = buttonInfo(html, "viewer-fit-preview");
      const apply = buttonInfo(html, "viewer-fit-apply");
      const undo = buttonInfo(html, "viewer-fit-undo");
      if (scenario.name === "active" || scenario.name === "disabled") {
        assert.ok(preview, `${lang}/${scenario.name}: preview control is required`);
        assert.equal(preview.type, "button");
        assert.ok(preview.label.length > 0, `${lang}/${scenario.name}: preview needs an accessible label`);
        if (lang === "ko") assert.match(preview.label, /[가-힣]/);
        else assert.doesNotMatch(preview.label, /[가-힣]/);
      }
      if (scenario.name === "active") {
        assert.equal(preview!.disabled, false, `${lang}: supported idle viewer can preview`);
      }
      if (scenario.name === "disabled") {
        assert.equal(preview!.disabled, true, `${lang}: unsupported or blocked viewer disables preview`);
        if (apply) assert.equal(apply.disabled, true, `${lang}: apply is disabled while unavailable`);
      }
      if (apply) assert.equal(apply.type, "button");
      if (scenario.name === "applied") {
        assert.ok(undo, `${lang}: applied ticket exposes undo`);
        assert.equal(undo.type, "button");
        assert.equal(undo.disabled, false, `${lang}: applied ticket allows one-click restore`);
        assert.match(html, /1200/, `${lang}: applied result shows viewer width`);
        assert.match(html, /675/, `${lang}: applied result shows viewer height`);
        assert.match(html, /63\s*%/, `${lang}: applied result shows scale percent`);
      } else {
        assert.ok(!undo || undo.disabled, `${lang}/${scenario.name}: no stale or enabled undo without its applied ticket`);
      }
      const status = statusText(html);
      if (requiredStatus.has(scenario.name)) {
        assert.ok(status, `${lang}/${scenario.name}: status result/reason is required`);
        assert.ok(status.length > 0, `${lang}/${scenario.name}: status text must not be empty`);
        if (lang === "ko") assert.match(status, /[가-힣]/);
        else assert.doesNotMatch(status, /[가-힣]/);
        statuses[lang][scenario.name] = status;
      } else if (status) {
        if (lang === "ko") assert.match(status, /[가-힣]/);
        else assert.doesNotMatch(status, /[가-힣]/);
      }
    }
  }
  for (const scenario of scenarios) {
    assert.notEqual(markup.en[scenario.name], markup.ko[scenario.name],
      `${scenario.name}: English and Korean copy must differ`);
  }
  for (const lang of languages) {
    const list = [...requiredStatus].map((name) => statuses[lang][name]);
    assert.equal(new Set(list).size, list.length,
      `${lang}: disabled/applied/restored/conflict results must be distinguishable`);
  }
});

test("applied state without its own ticket keeps undo unavailable in both languages", () => {
  for (const lang of languages) {
    const { s, calls } = makeSession({ canFitViewer: true, state: "applied", ticket: false, size });
    const html = renderToStaticMarkup(createElement(view.ViewerFitControls, { s, lang }));
    assert.deepEqual(calls, []);
    const undo = buttonInfo(html, "viewer-fit-undo");
    assert.ok(!undo || undo.disabled, `${lang}: an old or missing ticket must not enable restore`);
    for (const [, attrs] of html.matchAll(/<button\b([^>]*)>/gi)) assert.match(attrs, /\btype="button"/);
  }
});

const driverHint = "viewer-fit-driver-hint";
const scaleHint = "viewer-fit-scale-hint";
const advisoryCopy = {
  en: {
    driver: /\bdriver\b/i,
    scale: /\bscal(?:e|ing)\b/i,
    shared: "Temporary fit is unavailable while the virtual display is shared.",
    pending: "The virtual display is not ready.",
    unavailable: "Temporary fit requires control of a ready, single virtual display.",
    promise: /\b(?:will (?:fix|restore|enable|resolve)|guarantee\w*)\b/i,
  },
  ko: {
    driver: /드라이버/,
    scale: /배율/,
    shared: "가상 화면을 공유하는 동안에는 임시 맞춤을 사용할 수 없습니다.",
    pending: "가상 화면이 아직 준비되지 않았습니다.",
    unavailable: "임시 맞춤에는 준비된 단일 가상 화면과 제어 권한이 필요합니다.",
    promise: /반드시|보장|(?:설치|재설치)하면[^.。]*(?:해결됩니다|사용할 수 있습니다)/,
  },
};

function assertAdvisory(html: string, id: string, lang: Lang, topic: "driver" | "scale") {
  const hint = statusText(html, id);
  assert.ok(hint, `${lang}: expected nonempty ${id}`);
  assert.match(hint, advisoryCopy[lang][topic]);
  if (lang === "en") assert.doesNotMatch(hint, /[가-힣]/);
  assert.doesNotMatch(hint, advisoryCopy[lang].promise);
}

function renderUnavailable(lang: Lang, displayState: DisplayState, layoutState?: DisplayState, monitors?: LayoutMonitors) {
  const { s, calls } = makeSession({
    canFitViewer: false, state: "idle", ticket: false, size: null, displayState, layoutState, monitors,
  });
  const html = renderToStaticMarkup(createElement(view.ViewerFitControls, { s, lang }));
  assert.deepEqual(calls, []);
  const preview = buttonInfo(html, "viewer-fit-preview");
  assert.ok(preview?.disabled, `${lang}: unavailable viewer must disable preview`);
  for (const [, attrs] of html.matchAll(/<button\b([^>]*)>/gi)) {
    assert.match(attrs, /\sdisabled(?=[\s=/>])/, `${lang}: unavailable viewer must disable every button`);
  }
  return html;
}

for (const lang of languages) {
  test(`${lang}: Windows support note gives driver guidance without offering a fit action`, () => {
    const html = renderToStaticMarkup(createElement(view.ViewerFitSupportNote, { lang }));
    assertAdvisory(html, driverHint, lang, "driver");
    assert.doesNotMatch(html, /<button\b/i);
  });

  test(`${lang}: failed Windows setup gives driver guidance with fit disabled`, () => {
    const html = renderUnavailable(lang, "failed");
    assertAdvisory(html, driverHint, lang, "driver");
    assert.equal(statusText(html, scaleHint), null);
  });

  test(`${lang}: scale failure gives scale guidance with fit disabled`, () => {
    const html = renderUnavailable(lang, "scaleFailed");
    assertAdvisory(html, scaleHint, lang, "scale");
    assert.equal(statusText(html, driverHint), null);
  });

  test(`${lang}: active layout failure overrides stale single-display readiness`, () => {
    const failed = renderUnavailable(lang, "ready", "failed", activeMonitors);
    assertAdvisory(failed, driverHint, lang, "driver");
    assert.equal(statusText(failed, scaleHint), null);

    const scaleFailed = renderUnavailable(lang, "ready", "scaleFailed", activeMonitors);
    assertAdvisory(scaleFailed, scaleHint, lang, "scale");
    assert.equal(statusText(scaleFailed, driverHint), null);
  });

  test(`${lang}: empty layout preserves single-display status`, () => {
    for (const layoutState of ["failed", "scaleFailed"] as const) {
      const html = renderUnavailable(lang, "ready", layoutState, []);
      assert.equal(statusText(html), advisoryCopy[lang].unavailable);
      assert.equal(statusText(html, driverHint), null);
      assert.equal(statusText(html, scaleHint), null);
    }
    const html = renderUnavailable(lang, "scaleFailed", "failed", []);
    assertAdvisory(html, scaleHint, lang, "scale");
    assert.equal(statusText(html, driverHint), null);
  });

  for (const otherState of ["failed", "scaleFailed", "ready"] as const) {
    for (const [displayState, layoutState] of [
      ["shared", otherState], [otherState, "shared"],
    ] as const) {
      test(`${lang}: sharing takes priority with display ${displayState} and layout ${layoutState}`, () => {
        for (const monitors of [[], activeMonitors]) {
          const html = renderUnavailable(lang, displayState, layoutState, monitors);
          assert.equal(statusText(html), advisoryCopy[lang].shared);
          assert.equal(statusText(html, driverHint), null);
          assert.equal(statusText(html, scaleHint), null);
        }
      });
    }
  }

  test(`${lang}: transient and unavailable states explain why fit is disabled`, () => {
    for (const state of ["prepared", "applying", "deferred"] as const) {
      assert.equal(statusText(renderUnavailable(lang, state)), advisoryCopy[lang].pending);
    }
    assert.equal(statusText(renderUnavailable(lang, "ready")), advisoryCopy[lang].unavailable);
  });

  test(`${lang}: a retained ticket cannot enable restore while fit is unavailable`, () => {
    const { s, calls } = makeSession({ canFitViewer: false, state: "applied", ticket: true, size });
    const html = renderToStaticMarkup(createElement(view.ViewerFitControls, { s, lang }));
    assert.deepEqual(calls, []);
    for (const [, attrs] of html.matchAll(/<button\b([^>]*)>/gi)) {
      assert.match(attrs, /\sdisabled(?=[\s=/>])/, `${lang}: unavailable viewer must disable every button`);
    }
  });
}
