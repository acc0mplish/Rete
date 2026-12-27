import assert from "node:assert/strict";
import { test } from "node:test";
import { SHORTCUT_MODES } from "../src/lib/keyboard-lock.ts";
import { SHORTCUT_PRESETS, shortcutGuide } from "../src/lib/shortcut-presets.ts";

test("shortcut presets map one-to-one to the existing session modes", () => {
  assert.deepEqual(SHORTCUT_PRESETS, [
    { id: "office", mode: "local" },
    { id: "game", mode: "fullscreen" },
    { id: "support", mode: "focus" },
  ]);
  assert.deepEqual(SHORTCUT_PRESETS.map(({ mode }) => mode).sort(), [...SHORTCUT_MODES].sort());
});

test("shortcut guides explain capture, limits, and release in Korean and English", () => {
  const expected = {
    ko: {
      local: ["사무", /캡처하지 않습니다/, /해제할 필요가 없습니다/],
      fullscreen: ["게임", /전체 화면.*때만/, /Esc를 길게.*해제/],
      focus: ["지원", /클릭.*포커스/, /Esc를 길게.*해제/],
    },
    en: {
      local: ["Office", /uncaptured/, /no system shortcut capture to release/],
      fullscreen: ["Game", /only.*full screen/, /hold Esc.*release/],
      focus: ["Support", /click.*focus/, /hold Esc.*release/],
    },
  } as const;

  for (const lang of ["ko", "en"] as const) {
    for (const mode of SHORTCUT_MODES) {
      const [title, behavior, release] = expected[lang][mode];
      const guide = shortcutGuide(mode, lang);

      assert.equal(guide.title, title);
      assert.match(guide.behavior, behavior);
      assert.match(guide.limitation, /Ctrl\+Alt\+Del/);
      assert.match(guide.limitation, lang === "ko" ? /일반 키.*OS와 브라우저.*보장되지/ : /Regular keys.*OS and browser.*may not be sent/);
      assert.match(guide.release, release);
      assert.match(guide.release, lang === "ko" ? /현재 연결에만/ : /only to the current connection/);
    }
  }
});
