import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let useImeForm: typeof import("../../src/components/management/useImeForm.ts").useImeForm;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ useImeForm } = await vite.ssrLoadModule("/src/components/management/useImeForm.ts") as { useImeForm: typeof useImeForm });
});

after(async () => { await vite?.close(); });

type Handlers = ReturnType<typeof useImeForm>;
const field = { tagName: "INPUT", type: "text" };
const search = { tagName: "INPUT", type: "search" };
const button = { tagName: "BUTTON", type: "submit" };
const form = { tagName: "FORM" };

function mount() {
  let handlers: Handlers | undefined;
  function Form() {
    handlers = useImeForm();
    return createElement("form", handlers);
  }
  renderToStaticMarkup(createElement(Form));
  assert.ok(handlers);
  return handlers;
}

function fire<E>(
  handler: ((event: E) => void) | undefined,
  target: object,
  nativeEvent: object = {},
) {
  assert.ok(handler);
  const calls = { prevented: false, stopped: false };
  handler({
    ...nativeEvent,
    target,
    currentTarget: form,
    nativeEvent,
    preventDefault: () => { calls.prevented = true; },
    stopPropagation: () => { calls.stopped = true; },
  } as E);
  return calls;
}

const allowed = { prevented: false, stopped: false };
const blocked = { prevented: true, stopped: true };
const enter = { key: "Enter", keyCode: 13, isComposing: false };

test("composing Enter leaves key default intact and blocks submit until keyup", () => {
  const handlers = mount();
  fire(handlers.onCompositionStart, field);
  const key = fire(handlers.onKeyDown, field, enter);
  assert.equal(key.prevented, false);
  assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);

  fire(handlers.onCompositionEnd, field);
  assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);
  fire(handlers.onKeyUp, field, enter);
  assert.deepEqual(fire(handlers.onSubmitCapture, form, { submitter: button }), allowed);
  assert.deepEqual(fire(handlers.onKeyDown, field, enter), allowed);
  assert.deepEqual(fire(handlers.onSubmitCapture, form), allowed);
});

test("unrelated keydown and keyup keep repeated IME Enter protected until Enter release", () => {
  const handlers = mount();
  fire(handlers.onCompositionStart, field);
  fire(handlers.onKeyDown, field, enter);
  fire(handlers.onCompositionEnd, field);
  for (const key of [
    { key: "Shift", keyCode: 16 },
    { key: "Control", keyCode: 17 },
    { key: "a", keyCode: 65 },
  ]) {
    assert.deepEqual(fire(handlers.onKeyDown, field, key), allowed);
    assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);
    assert.deepEqual(fire(handlers.onKeyUp, field, key), allowed);
    assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);
  }
  assert.deepEqual(fire(handlers.onKeyDown, field, { ...enter, repeat: true }), allowed);
  assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);

  fire(handlers.onKeyUp, field, enter);
  assert.deepEqual(fire(handlers.onSubmitCapture, form), allowed);
  assert.deepEqual(fire(handlers.onKeyDown, field, { ...enter, repeat: false }), allowed);
  assert.deepEqual(fire(handlers.onSubmitCapture, form), allowed);
});

test("changing keyboard target releases pending IME Enter even for unrelated keys", () => {
  for (const event of ["onKeyDown", "onKeyUp"] as const) {
    const handlers = mount();
    fire(handlers.onKeyDown, field, { ...enter, isComposing: true });
    fire(handlers.onBlur, search);
    assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);
    fire(handlers[event], search, { key: "Shift", keyCode: 16 });
    assert.deepEqual(fire(handlers.onSubmitCapture, form), allowed);
  }
});

test("native IME signals guard search Enter and release on blur or a fresh normal Enter", () => {
  for (const [ime, release] of [
    [{ ...enter, keyCode: 229 }, "blur"],
    [{ ...enter, isComposing: true }, "keydown"],
  ] as const) {
    const handlers = mount();
    assert.equal(fire(handlers.onKeyDown, search, ime).prevented, false);
    assert.deepEqual(fire(handlers.onSubmitCapture, form), blocked);
    if (release === "blur") fire(handlers.onBlur, search);
    else assert.deepEqual(fire(handlers.onKeyDown, search, enter), allowed);
    assert.deepEqual(fire(handlers.onSubmitCapture, form), allowed);
  }
});

test("composing Escape stops propagation while ordinary Escape passes through", () => {
  const handlers = mount();
  const escape = { ...enter, key: "Escape", keyCode: 27 };
  fire(handlers.onCompositionStart, search);
  assert.deepEqual(fire(handlers.onKeyDown, search, escape), { prevented: false, stopped: true });
  assert.deepEqual(fire(handlers.onSubmitCapture, form), allowed);
  fire(handlers.onCompositionEnd, search);
  fire(handlers.onKeyUp, search, escape);
  assert.deepEqual(fire(handlers.onKeyDown, search, escape), allowed);
});

test("IME protection is local to the form and excludes unrelated controls", () => {
  const composing = mount();
  const other = mount();
  fire(composing.onCompositionStart, field);
  fire(composing.onKeyDown, field, enter);
  assert.deepEqual(fire(other.onKeyDown, field, enter), allowed);
  assert.deepEqual(fire(other.onSubmitCapture, form), allowed);
  assert.deepEqual(fire(composing.onSubmitCapture, form), blocked);

  assert.deepEqual(fire(composing.onKeyDown, search, enter), allowed);
  assert.deepEqual(fire(composing.onSubmitCapture, form), allowed);

  for (const control of [button, { tagName: "INPUT", type: "checkbox" }]) {
    const handlers = mount();
    fire(handlers.onCompositionStart, control);
    assert.deepEqual(fire(handlers.onKeyDown, control, { ...enter, keyCode: 229 }), allowed);
    assert.deepEqual(fire(handlers.onSubmitCapture, form, { submitter: button }), allowed);
    assert.deepEqual(fire(handlers.onKeyDown, control, {
      key: "Escape", keyCode: 229, isComposing: true,
    }), allowed);
  }
});
