import assert from "node:assert/strict";
import { test } from "node:test";
import {
  currentPaletteAction,
  filterPaletteActions,
  paletteShortcut,
  type PaletteAction,
} from "../src/lib/palette-actions.ts";

const settings = { id: "settings", kind: "settings", section: "general", label: "Général", hint: "Open settings" } as const;
const device = { id: "device", kind: "device", server: "relay", code: "123 456", label: "Office   PC", hint: "Saved device" } as const;
const session = { id: "session", kind: "session", sessionId: "desktop", label: "Office PC", hint: "Active session" } as const;
const actions = [settings, device, session] as const;

test("palette search normalizes Unicode, case, whitespace and device codes", () => {
  assert.deepEqual(filterPaletteActions(actions, "  GE\u0301NE\u0301RAL "), [settings]);
  assert.deepEqual(filterPaletteActions(actions, "open\t settings"), [settings]);
  const matches = filterPaletteActions(actions, " OFFICE\nPC ");
  assert.deepEqual(matches, [device, session]);
  assert.equal(matches[0], device);
  assert.equal(matches[1], session);
  assert.deepEqual(filterPaletteActions(actions, "23\t45"), [device]);
  assert.deepEqual(filterPaletteActions(actions, "relay"), []);
  assert.deepEqual(filterPaletteActions(actions, " \n "), actions);
});

test("palette shortcut requires one primary modifier and a fresh, unhandled K", () => {
  const ctrlK = {
    key: "k",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    keyCode: 75,
  };
  assert.equal(paletteShortcut(ctrlK), true);
  assert.equal(paletteShortcut({ ...ctrlK, key: "K", ctrlKey: false, metaKey: true }), true);
  for (const override of [
    { key: "j" }, { ctrlKey: false }, { metaKey: true }, { altKey: true },
    { shiftKey: true }, { repeat: true }, { isComposing: true },
    { defaultPrevented: true }, { keyCode: 229 },
  ]) {
    assert.equal(paletteShortcut({ ...ctrlK, ...override }), false, JSON.stringify(override));
  }
});

test("palette selection resolves the current object only for a unique, unchanged target", () => {
  for (const action of actions) {
    assert.equal(currentPaletteAction(actions, { ...action, label: "Old label", hint: "" }), action);
  }

  const stale: PaletteAction[] = [
    { ...settings, id: "missing" },
    { ...settings, section: "server" },
    { ...device, server: "other" },
    { ...device, code: "456789" },
    { ...session, sessionId: "closed" },
    { ...device, id: settings.id },
  ];
  for (const action of stale) {
    assert.equal(currentPaletteAction(actions, action), null, JSON.stringify(action));
  }
  assert.equal(currentPaletteAction([...actions, device], device), null);
  assert.equal(currentPaletteAction([{ ...session, id: device.id }, ...actions], device), null);
});
