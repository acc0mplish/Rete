import assert from "node:assert/strict";
import { test } from "node:test";
import { localNavigationAction } from "../src/lib/keystroke-display.ts";

const event = {
  isTrusted: true,
  defaultPrevented: false,
  isComposing: false,
  location: 0,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  getModifierState: (_modifier: string) => false,
  keyCode: 0,
  get key(): never { throw new Error("Character-bearing key read"); },
  get code(): never { throw new Error("Physical key read"); },
};

test("recognizes only eight local navigation names", () => {
  const names = ["pageUp", "pageDown", "end", "home", "left", "up", "right", "down"];
  for (let code = 0; code <= 255; code++) {
    const input = Object.create(event);
    input.keyCode = code;
    assert.equal(localNavigationAction(input), names[code - 33], `numeric ID ${code}`);
  }
});

test("rejects combinations, composition, nonstandard locations and synthetic events", () => {
  const blocked = [
    { altKey: true }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true },
    { getModifierState: (modifier: string) => modifier === "AltGraph" },
    { isComposing: true }, { location: 3 }, { isTrusted: false }, { defaultPrevented: true },
  ];
  for (const fields of blocked) {
    const input = Object.assign(Object.create(event), { keyCode: 37 }, fields);
    assert.equal(localNavigationAction(input), undefined);
  }
});
