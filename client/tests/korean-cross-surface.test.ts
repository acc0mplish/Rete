import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIme } from "../src/lib/local-ime.ts";

type FakeField = EventTarget & {
  value: string;
  readOnly: boolean;
  focus(): void;
};

function setup() {
  const fields: FakeField[] = [];
  const doc: any = Object.assign(new EventTarget(), {
    activeElement: null as EventTarget | null,
    hidden: false,
    hasFocus: () => true,
    createElement() {
      const field = Object.assign(new EventTarget(), {
        value: "",
        readOnly: true,
        classList: { toggle() {}, remove() {} },
        setAttribute() {},
        focus() { doc.activeElement = field; },
        remove() {},
      }) as unknown as FakeField;
      fields.push(field);
      return field;
    },
  });
  const surface = () => {
    const screen = Object.assign(new EventTarget(), {
      ownerDocument: doc,
      appendChild() {},
    });
    const commits: string[] = [];
    const ime = new LocalIme(screen as unknown as HTMLElement, "Remote input",
      new AbortController().signal, text => commits.push(text));
    const field = ime.field as unknown as FakeField;
    field.readOnly = false;
    field.focus();
    return { ime, field, commits };
  };
  return { doc, fields, surface };
}

function composition(field: FakeField, type: string, data?: string) {
  field.dispatchEvent(Object.assign(new Event(type), data === undefined ? {} : { data }));
}

function input(field: FakeField, text: string, inputType = "insertText", isComposing = false) {
  field.value = text;
  field.dispatchEvent(Object.assign(new Event("input"), { inputType, data: text, isComposing }));
}

test("swapped compositionend and input order commits one confirmation", () => {
  const { surface } = setup();
  const { field, commits } = surface();

  // compositionend is delivered before the trailing input notification.
  composition(field, "compositionstart");
  field.value = "한";
  composition(field, "compositionend", "한");
  input(field, "한");
  assert.deepEqual(commits, ["한"]);

  // input arrives before compositionend while the composition is still active.
  composition(field, "compositionstart");
  field.value = "글";
  input(field, "글");
  assert.deepEqual(commits, ["한"]);
  composition(field, "compositionend", "글");
  assert.deepEqual(commits, ["한", "글"]);
  assert.equal(field.value, "");
});

test("double notification is not duplicated and identical user input is kept", () => {
  const { surface } = setup();
  const { field, commits } = surface();

  // Two direct insertions of the same character are two user inputs.
  input(field, "가");
  input(field, "가");
  assert.deepEqual(commits, ["가", "가"]);

  // The browser notifies the same confirmation twice.
  composition(field, "compositionstart");
  field.value = "한";
  composition(field, "compositionend", "한");
  composition(field, "compositionend", "한");
  input(field, "한");
  assert.deepEqual(commits, ["가", "가", "한"]);

  // A separate composition of the same syllable is preserved.
  composition(field, "compositionstart");
  field.value = "한";
  composition(field, "compositionend", "한");
  assert.deepEqual(commits, ["가", "가", "한", "한"]);

  // A fresh physical key press starts a new direct input of the same syllable.
  field.dispatchEvent(new Event("keydown"));
  input(field, "한");
  assert.deepEqual(commits, ["가", "가", "한", "한", "한"]);
});

test("reset during composition discards delayed events from the old surface", () => {
  const { surface } = setup();
  const first = surface();
  composition(first.field, "compositionstart");
  first.field.value = "늦";
  first.ime.reset();

  // Delayed termination and input from the interrupted composition.
  composition(first.field, "compositionend", "늦");
  input(first.field, "늦");
  assert.deepEqual(first.commits, []);
  assert.equal(first.field.value, "");

  // The next surface commits its own composition.
  const second = surface();
  first.field.value = "늦";
  input(first.field, "늦");
  assert.deepEqual(first.commits, []);
  composition(second.field, "compositionstart");
  second.field.value = "글";
  composition(second.field, "compositionend", "글");
  assert.deepEqual(second.commits, ["글"]);
  assert.deepEqual(first.commits, []);

  // A new key press re-enables the first surface after a reset.
  first.field.focus();
  first.field.dispatchEvent(new Event("keydown"));
  input(first.field, "각");
  assert.deepEqual(first.commits, ["각"]);
});

test("returning without keydown rejects old input once and accepts new text", () => {
  for (const refocusBeforeInput of [false, true]) {
    const { surface } = setup();
    const first = surface();
    composition(first.field, "compositionstart");
    first.field.value = "늦";
    first.ime.reset();
    const second = surface();
    composition(first.field, "compositionend", "늦");
    if (refocusBeforeInput) first.field.focus();
    input(first.field, "늦");
    assert.deepEqual(first.commits, []);
    first.field.focus();
    input(first.field, "늦");
    input(first.field, "!");
    composition(first.field, "compositionstart");
    composition(first.field, "compositionend", "글");
    input(first.field, "글");
    assert.deepEqual(first.commits, ["늦", "!", "글"]);
    assert.deepEqual(second.commits, []);
  }
});

test("confirmation belongs only to the focused surface", () => {
  const { surface } = setup();
  const first = surface();
  const second = surface();
  first.field.focus();
  composition(first.field, "compositionstart");
  first.field.value = "한";
  second.field.focus();
  composition(first.field, "compositionend", "한");
  assert.deepEqual(first.commits, []);

  composition(second.field, "compositionstart");
  second.field.value = "글";
  composition(second.field, "compositionend", "글");
  assert.deepEqual(second.commits, ["글"]);
  assert.deepEqual(first.commits, []);
});

test("keydown and handles cannot revive an interrupted composition after refocus", () => {
  const { surface } = setup();
  const { field, ime, commits } = surface();
  composition(field, "compositionstart");
  field.value = "늦";
  ime.reset();
  surface();
  field.focus();
  const key = Object.assign(new Event("keydown"), { key: "a" }) as KeyboardEvent;
  field.dispatchEvent(key);
  assert.equal(ime.handles(key), true);
  composition(field, "compositionend", "늦");
  input(field, "늦");
  assert.deepEqual(commits, []);
  input(field, "새");
  input(field, "글");
  assert.deepEqual(commits, ["새", "글"]);
});

for (const end of ["absent", "before-key", "after-key"]) {
  test("identical fresh syllable after interruption with end " + end, () => {
    const { surface } = setup();
    const { field, ime, commits } = surface();
    composition(field, "compositionstart");
    field.value = "한";
    ime.reset();
    field.focus();
    if (end === "before-key") composition(field, "compositionend", "한");
    field.dispatchEvent(new Event("keydown"));
    input(field, "한", "insertCompositionText", true);
    input(field, "한", "insertCompositionText", false);
    assert.deepEqual(commits, []);
    if (end === "after-key") {
      composition(field, "compositionend", "한");
      input(field, "한");
      assert.deepEqual(commits, []);
      field.dispatchEvent(new Event("keydown"));
    }
    input(field, "한");
    assert.deepEqual(commits, ["한"]);
  });
}

test("reset after confirmation preserves only the immediate companion guard", async () => {
  const { surface, doc } = setup();
  const { ime, field, commits } = surface();
  composition(field, "compositionstart");
  composition(field, "compositionend", "한");
  ime.reset();
  doc.activeElement = null;
  field.focus();
  input(field, "한");
  assert.deepEqual(commits, ["한"]);
  composition(field, "compositionstart");
  composition(field, "compositionend", "한");
  await new Promise(resolve => setTimeout(resolve, 150));
  input(field, "한");
  assert.deepEqual(commits, ["한", "한", "한"]);
});
