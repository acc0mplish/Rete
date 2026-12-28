import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIme } from "../src/lib/local-ime.ts";

function setup() {
  const field = Object.assign(new EventTarget(), {
    value: "",
    readOnly: true,
    classList: { toggle() {}, remove() {} },
    setAttribute() {},
    focus() { doc.activeElement = field; },
  });
  const doc = Object.assign(new EventTarget(), {
    activeElement: field as EventTarget | null,
    hidden: false,
    hasFocus: () => true,
    createElement: () => field,
  });
  const screen = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    appendChild() {},
  });
  const commits: string[] = [];
  const ime = new LocalIme(screen as unknown as HTMLElement, "Remote input",
    new AbortController().signal, text => commits.push(text));
  field.readOnly = false;
  return { ime, field, doc, commits };
}

function keyEvent(key: string, code: string, modifiers: KeyboardEventInit = {}) {
  return Object.assign(new Event("keydown", { cancelable: true }), {
    key, code, getModifierState: () => false, ...modifiers,
  }) as KeyboardEvent;
}

test("Korean IME switches stay local and preserve the browser default", () => {
  const { ime, commits } = setup();
  for (const event of [
    keyEvent("HangulMode", "AltRight", { altKey: true }),
    keyEvent("HanjaMode", "ControlRight", { ctrlKey: true }),
    keyEvent("Unidentified", "Lang1", { altKey: true }),
    keyEvent("Unidentified", "Lang2", { ctrlKey: true }),
  ]) {
    assert.equal(ime.handles(event), true, event.code);
    assert.equal(event.defaultPrevented, false, event.code);
  }
  assert.deepEqual(commits, []);
});

test("LocalIme commits confirmed Korean text once despite trailing input", () => {
  const { field, commits } = setup();
  field.dispatchEvent(new Event("compositionstart"));
  field.value = "한";
  field.dispatchEvent(Object.assign(new Event("input"), { isComposing: true, inputType: "insertText" }));
  assert.deepEqual(commits, []);
  field.value = "한글";
  field.dispatchEvent(Object.assign(new Event("compositionend"), { data: "한글" }));
  field.dispatchEvent(Object.assign(new Event("input"), { inputType: "insertText", data: "한글" }));
  assert.deepEqual(commits, ["한글"]);
  assert.equal(field.value, "");
});

test("LocalIme discards canceled Korean composition", () => {
  const { field, doc, commits } = setup();
  field.dispatchEvent(new Event("compositionstart"));
  field.value = "한";
  field.dispatchEvent(Object.assign(new Event("compositionend"), { data: "" }));
  assert.equal(field.value, "");

  field.dispatchEvent(new Event("compositionstart"));
  field.value = "한";
  doc.dispatchEvent(new Event("pointerdown"));
  field.dispatchEvent(Object.assign(new Event("compositionend"), { data: "한" }));
  assert.deepEqual(commits, []);
  assert.equal(field.value, "");
});

test("LocalIme leaves ordinary shortcuts available for physical key forwarding", () => {
  const { ime } = setup();
  for (const event of [
    keyEvent("Control", "ControlRight", { ctrlKey: true }),
    keyEvent("Alt", "AltRight", { altKey: true }),
    keyEvent("c", "KeyC", { ctrlKey: true }),
    keyEvent("x", "KeyX", { altKey: true }),
    keyEvent("v", "KeyV", { metaKey: true }),
  ]) {
    assert.equal(ime.handles(event), false, event.key);
    assert.equal(event.defaultPrevented, false, event.key);
  }
});
