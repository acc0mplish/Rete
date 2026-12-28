import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import type * as View from "../src/components/CommandPalette.tsx";
import type { PaletteAction } from "../src/lib/palette-actions.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;

const action = { id: "device", kind: "device", label: "Desk", hint: "123", server: "relay", code: "123" } satisfies PaletteAction;
const replacement = { ...action, code: "456" };
const down = { type: "keydown", repeat: false, isComposing: false, keyCode: 13 };
const up = { ...down, type: "keyup" };

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/CommandPalette.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

test("renders a closed native dialog with localized accessible controls and empty state", () => {
  for (const [lang, title, search, empty] of [
    ["en", "Command palette", "Search commands", "No matching commands"],
    ["ko", "명령 팔레트", "명령 검색", "일치하는 명령 없음"],
  ] as const) {
    const html = renderToStaticMarkup(createElement(view.CommandPalette, {
      actions: [], lang, relay: "relay.example.test:443", blocked: true, onChoose: () => assert.fail("SSR activated a command"),
    }));
    assert.match(html, /<button[^>]+aria-haspopup="dialog"[^>]+disabled=""/);
    assert.match(html, /<dialog[^>]+aria-labelledby="[^"]+"/);
    assert.doesNotMatch(html, /<dialog[^>]+\sopen(?:[\s=>])/);
    assert.ok(html.includes(title));
    assert.ok(html.includes(`role="combobox" aria-label="${search}"`));
    assert.ok(html.includes(`role="status">${empty}`));
  }
});

function dialogKey(key: string, desktop: boolean, overrides: Partial<KeyboardEvent> = {}, composing = false) {
  let stopped = false;
  let prevented = false;
  const event = {
    type: "keydown", key, keyCode: 0, ctrlKey: false, metaKey: false, ...overrides,
    stopPropagation() { stopped = true; },
    preventDefault() { prevented = true; },
  };
  const proceed = view.guardPaletteKey(event, desktop, composing);
  assert.equal(stopped, true, key);
  return { prevented, proceed };
}

test("dialog isolates background shortcuts and cancels WebView defaults only on desktop keydown", () => {
  for (const desktop of [true, false]) {
    assert.equal(dialogKey("F5", desktop).prevented, desktop);
    for (const key of ["r", "p", "f", "g", "j", "u"]) {
      assert.equal(dialogKey(key, desktop, { ctrlKey: true }).prevented, desktop);
      assert.equal(dialogKey(key.toUpperCase(), desktop, { metaKey: true }).prevented, desktop);
      assert.equal(dialogKey(key, desktop, { ctrlKey: true, type: "keyup" }).prevented, false);
      assert.equal(dialogKey(key, desktop).prevented, false);
    }
  }
});

test("dialog preserves editing and IME defaults while keeping events inside the palette", () => {
  for (const key of ["a", "c", "v", "x", "z", "k"]) {
    assert.deepEqual(dialogKey(key, true, { ctrlKey: true }), { prevented: false, proceed: true });
  }
  const ignored = { prevented: false, proceed: false };
  assert.deepEqual(dialogKey("F5", true, {}, true), ignored);
  assert.deepEqual(dialogKey("f", true, { metaKey: true, keyCode: 229 }), ignored);
});

test("Enter arms on keydown and commits once after repeated keydowns end", () => {
  const armed = view.paletteEnter(null, action, down);
  assert.deepEqual(armed, { pending: action, chosen: null });
  const repeated = view.paletteEnter(armed.pending, action, { ...down, repeat: true });
  assert.deepEqual(repeated, armed);
  const latest = { ...action, label: "Updated desk" };
  const released = view.paletteEnter(repeated.pending, latest, up);
  assert.equal(released.chosen, latest);
  assert.equal(view.paletteEnter(released.pending, latest, up).chosen, null);
  assert.equal(view.paletteEnter(null, action, { ...down, repeat: true }).pending, null);
});

test("Enter release rejects a replaced target, lost focus, canceled press and IME", () => {
  assert.equal(view.paletteEnter(action, replacement, up).chosen, null);
  assert.equal(view.paletteEnter(action, null, up).chosen, null);
  assert.equal(view.paletteEnter(null, action, up).chosen, null);
  for (const event of [{ ...down, isComposing: true }, { ...up, keyCode: 229 }]) {
    assert.deepEqual(view.paletteEnter(action, action, event), { pending: null, chosen: null });
  }
});

test("Enter release rejects a session whose instance, relay or code changed while held", () => {
  const session = {
    id: "session",
    kind: "session",
    sessionId: "desktop",
    server: "relay",
    code: "123",
    instance: 1,
    label: "Desk",
    hint: "Active session",
  } satisfies PaletteAction;
  const armed = view.paletteEnter(null, session, down);
  assert.equal(armed.pending, session);
  for (const change of [{ instance: 2 }, { server: "other" }, { code: "456" }]) {
    assert.deepEqual(view.paletteEnter(armed.pending, { ...session, ...change }, up), {
      pending: null,
      chosen: null,
    }, JSON.stringify(change));
  }

  const renamed = { ...session, label: "Renamed desk", hint: "Updated session" };
  const released = view.paletteEnter(armed.pending, renamed, up);
  assert.equal(released.chosen, renamed);
  assert.equal(released.pending, null);
});

test("close suppresses native Enter clicks until release so repeats cannot reach restored focus", () => {
  const armed = { current: false };
  let prevented = 0;
  const press = (event: typeof down, focused = true, key = "Enter") =>
    view.paletteCloseKey(armed, { ...event, key, preventDefault() { prevented++; } }, focused);

  assert.equal(press(down), false);
  assert.equal(press({ ...down, repeat: true }), false);
  assert.equal(prevented, 2);
  assert.equal(press(up), true);
  assert.equal(press(up), false);
  for (const cancel of [
    () => press(down, false),
    () => press({ ...down, isComposing: true }),
    () => press({ ...down, keyCode: 229 }),
    () => press({ ...down, type: "keypress" }),
  ]) {
    assert.equal(press(down), false);
    assert.equal(cancel(), false);
    assert.equal(press({ ...down, repeat: true }), false);
    assert.equal(press(up), false);
  }
  const beforeSpace = prevented;
  assert.equal(press(down, true, " "), false);
  assert.equal(press(up, true, " "), false);
  assert.equal(prevented, beforeSpace);
});

test("held search Enter cannot activate restored focus after pointer Close or Escape", () => {
  for (const cancel of ["pointer Close", "Escape", "window blur", "unmount"]) {
    const host = new EventTarget();
    let open = true;
    const guard = view.guardPaletteEnter(host as Window, () => open);
    const send = (type: string, key = "Enter", repeat = false) => {
      const event = Object.assign(new Event(type, { cancelable: true }), { key, repeat });
      host.dispatchEvent(event);
      return event.defaultPrevented;
    };
    assert.equal(send("keydown", "Enter", true), false);
    if (cancel === "Escape") assert.equal(send("keydown", "Escape"), false);
    if (cancel === "window blur") send("blur");
    if (cancel === "unmount") guard.abort();
    open = false;
    assert.equal(send("keyup", "Escape"), false);
    const held = cancel === "pointer Close" || cancel === "Escape";
    assert.equal(send("keydown", "Enter", true), held, cancel);
    assert.equal(send("keyup"), held, cancel);
    assert.equal(guard.signal.aborted, true);
    assert.equal(send("keydown", "Enter", true), false);
  }
});

test("normal Enter release and a fresh press after missed release remain available", () => {
  for (const open of [true, false]) {
    const host = new EventTarget();
    const guard = view.guardPaletteEnter(host as Window, () => open);
    const event = Object.assign(new Event(open ? "keyup" : "keydown", { cancelable: true }), {
      key: "Enter", repeat: false,
    });
    assert.equal(host.dispatchEvent(event), true);
    assert.equal(guard.signal.aborted, true);
  }
});
