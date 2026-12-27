import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import type Picker from "../src/components/ShortcutPresetPicker.tsx";
import type { Lang } from "../src/lib/i18n.ts";
import type { ShortcutMode } from "../src/lib/keyboard-lock.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let ShortcutPresetPicker: typeof Picker;
let setLang: (lang: Lang) => void;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [
      react(),
      {
        name: "shortcut-preset-i18n-ssr",
        enforce: "pre",
        transform(code, id, options) {
          if (!options?.ssr || !id.endsWith("/src/lib/i18n.ts")) return;
          // Both hooks can read the same locale snapshot during static rendering.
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
  ({ default: ShortcutPresetPicker } = await vite.ssrLoadModule("/src/components/ShortcutPresetPicker.tsx"));
  ({ setLang } = await vite.ssrLoadModule("/src/lib/i18n.ts"));
});

after(async () => {
  await vite?.close();
});

function render(lang: Lang, shortcutMode: ShortcutMode, canCaptureKeyboard = true) {
  setLang(lang);
  return renderToStaticMarkup(createElement(ShortcutPresetPicker, {
    s: {
      shortcutMode,
      canCaptureKeyboard,
      setShortcutMode: () => assert.fail("Rendering must not change the session mode"),
    },
  }));
}

function assertSelected(html: string, mode: ShortcutMode) {
  const radios = [...html.matchAll(/<input\b[^>]*>/g)].map(([radio]) => radio);
  assert.equal(radios.length, 3);
  assert.equal(radios.filter((radio) => radio.includes('checked=""')).length, 1);
  const selected = radios.find((radio) => radio.includes(`value="${mode}"`));
  assert.match(selected ?? "", /\bchecked=""/);
  for (const radio of radios) {
    assert.match(radio, /type="radio"/);
    for (const attribute of ["aria-labelledby", "aria-describedby"]) {
      const target = radio.match(new RegExp(`${attribute}="([^"]+)"`))?.[1];
      assert.ok(target && html.includes(`id="${target}"`));
    }
  }
}

test("presets show the current session mode with localized modes, limits and release guidance", () => {
  const english = render("en", "focus");
  assertSelected(english, "focus");
  assert.match(english, /Office · Never/);
  assert.match(english, /Game · Only in fullscreen/);
  assert.match(english, /Support · When the remote screen has focus/);
  assert.match(english, /Press and hold Esc/);
  assert.match(english, /Ctrl\+Alt\+Del/);
  assert.match(english, /<details[^>]*><summary>Current shortcut guide · Support<\/summary>/);

  const korean = render("ko", "fullscreen");
  assertSelected(korean, "fullscreen");
  assert.match(korean, /게임 · 전체 화면에서만/);
  assert.match(korean, /Esc를 길게/);
  assert.match(korean, /<details[^>]*><summary>현재 단축키 안내 · 게임<\/summary>/);
});

test("unavailable capture disables selection and preserves the current profile", () => {
  const html = render("en", "local", false);
  assertSelected(html, "local");
  assert.match(html, /<fieldset[^>]+disabled=""[^>]*>/);
  assert.match(html, /role="status">System shortcuts cannot be captured right now\./);
  assert.match(html, /<summary>Current shortcut guide · Office<\/summary>/);
  assert.doesNotMatch(render("en", "local"), /\bdisabled=""|role="status"/);
});
