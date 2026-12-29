import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIme } from "../src/lib/local-ime.ts";

function setup() {
  const state = { focused: true };
  let field: any;
  const doc: any = Object.assign(new EventTarget(), {
    activeElement: null as EventTarget | null,
    hidden: false,
    hasFocus: () => state.focused,
    createElement: () => (field = Object.assign(new EventTarget(), {
      value: "",
      readOnly: true,
      classList: { toggle() {}, remove() {} },
      setAttribute() {},
      focus() { doc.activeElement = field; },
    })),
  });
  const screen = Object.assign(new EventTarget(), {
    ownerDocument: doc,
    appendChild() {},
  });
  const commits: string[] = [];
  const ime = new LocalIme(screen as unknown as HTMLElement, "Remote input",
    new AbortController().signal, text => commits.push(text));
  field.readOnly = false;
  doc.activeElement = field;
  return { ime, field, doc, state, commits };
}

function composition(field: any, type: string, data?: string) {
  field.dispatchEvent(Object.assign(new Event(type), data === undefined ? {} : { data }));
}

function input(field: any, text: string, inputType = "insertText", isComposing = false) {
  field.value = text;
  field.dispatchEvent(Object.assign(new Event("input"), { inputType, data: text, isComposing }));
}

function keydown(key: string, code: string, init: Record<string, unknown> = {}) {
  return Object.assign(new Event("keydown", { cancelable: true }), {
    key, code, getModifierState: () => false, ...init,
  }) as unknown as KeyboardEvent;
}

test("composition stages and final consonant combination wait for one confirmation", () => {
  const { field, commits } = setup();
  composition(field, "compositionstart");
  for (const value of ["ㄱ", "가", "각"]) {
    field.value = value;
    composition(field, "compositionupdate", value);
  }
  assert.deepEqual(commits, []);
  composition(field, "compositionend", "각");
  assert.deepEqual(commits, ["각"]);
  assert.equal(field.value, "");

  composition(field, "compositionstart");
  for (const value of ["ㄷ", "다", "달", "닭"]) {
    field.value = value;
    composition(field, "compositionupdate", value);
  }
  assert.deepEqual(commits, ["각"]);
  composition(field, "compositionend", "닭");
  assert.deepEqual(commits, ["각", "닭"]);
});

test("candidate confirmation commits only the chosen character once", () => {
  const { field, commits } = setup();
  composition(field, "compositionstart");
  for (const value of ["ㅎ", "하", "한"]) {
    field.value = value;
    composition(field, "compositionupdate", value);
  }
  assert.deepEqual(commits, []);
  // The selected Hanja candidate replaces the composing syllable.
  field.value = "\u97D3";
  composition(field, "compositionend", "\u97D3");
  assert.deepEqual(commits, ["\u97D3"]);
  // A trailing input notification for the same confirmation is not repeated.
  input(field, "\u97D3");
  assert.deepEqual(commits, ["\u97D3"]);
  assert.equal(field.value, "");
});

test("a delayed end without companion input does not swallow fresh direct text", () => {
  const { ime, field, commits } = setup();
  composition(field, "compositionstart");
  ime.reset();
  input(field, "옛", "insertCompositionText", true);
  composition(field, "compositionend", "옛");
  input(field, "새");
  input(field, "새");
  assert.deepEqual(commits, ["새", "새"]);
});

test("direct input after refocus does not depend on an interrupted end or keydown", () => {
  for (const lateEnd of [false, true]) {
    const { ime, field, doc, commits } = setup();
    composition(field, "compositionstart");
    field.value = "옛";
    doc.activeElement = null;
    ime.reset();
    input(field, "밖");
    field.focus();
    input(field, "옛", "insertCompositionText", false);
    input(field, "옛", "insertText", true);
    input(field, "새");
    if (lateEnd) {
      composition(field, "compositionend", "옛");
      input(field, "옛");
    }
    input(field, "글");
    assert.deepEqual(commits, ["새", "글"]);
    composition(field, "compositionstart");
    composition(field, "compositionend", "끝");
    input(field, "끝");
    assert.deepEqual(commits, ["새", "글", "끝"]);
  }
});

test("Korean language keys stay local without intercepting shortcuts", () => {
  const { ime, commits } = setup();
  for (const event of [
    keydown("HangulMode", "Lang1"),
    keydown("HanjaMode", "Lang2"),
    keydown("Unidentified", "Lang1", { altKey: true }),
    keydown("Unidentified", "Lang2", { ctrlKey: true }),
  ]) {
    assert.equal(ime.handles(event), true, event.code);
    assert.equal(event.defaultPrevented, false, event.code);
  }
  for (const event of [
    keydown("c", "KeyC", { ctrlKey: true }),
    keydown("v", "KeyV", { metaKey: true }),
    keydown("x", "KeyX", { altKey: true }),
  ]) {
    assert.equal(ime.handles(event), false, event.key);
    assert.equal(event.defaultPrevented, false, event.key);
  }
  assert.deepEqual(commits, []);
});

test("cancellation discards composing text and keeps boundaries intact", () => {
  const { field, doc, state, commits } = setup();
  composition(field, "compositionstart");
  field.value = "취";
  composition(field, "compositionend", "");
  assert.deepEqual(commits, []);
  assert.equal(field.value, "");

  // A composition that started while unfocused does not commit later.
  doc.activeElement = null;
  composition(field, "compositionstart");
  field.value = "밖";
  doc.activeElement = field;
  composition(field, "compositionend", "밖");
  assert.deepEqual(commits, []);

  // Focus, visibility, and writability are checked at confirmation time.
  for (const block of [
    () => { state.focused = false; },
    () => { state.focused = true; doc.hidden = true; },
    () => { doc.hidden = false; field.readOnly = true; },
    () => { field.readOnly = false; doc.activeElement = null; },
  ]) {
    composition(field, "compositionstart");
    field.value = "한";
    block();
    composition(field, "compositionend", "한");
    assert.deepEqual(commits, []);
    state.focused = true;
    doc.hidden = false;
    field.readOnly = false;
    doc.activeElement = field;
  }

  composition(field, "compositionstart");
  field.value = "글";
  composition(field, "compositionend", "글");
  assert.deepEqual(commits, ["글"]);
});

test("empty companion consumes confirmation before identical direct text", () => {
  const { field, commits } = setup();
  composition(field, "compositionstart");
  composition(field, "compositionend", "한");
  input(field, "");
  input(field, "한");
  assert.deepEqual(commits, ["한", "한"]);
});

test("empty companion consumes canceled text without another keydown", () => {
  const { ime, field, commits } = setup();
  composition(field, "compositionstart");
  field.value = "한";
  ime.reset();
  composition(field, "compositionend", "한");
  input(field, "");
  assert.deepEqual(commits, []);
  input(field, "한");
  assert.deepEqual(commits, ["한"]);
});
