import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { loadNoticeText } from "../src/lib/notice-load.ts";

const pageHref = "https://rete.invalid/desktop/index.html?theme=dark#about";

function setup(t: TestContext, respond: (signal: AbortSignal) => Promise<Response>) {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { href: pageHref } },
  });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else Reflect.deleteProperty(globalThis, "window");
  });

  const controller = new AbortController();
  const addListener = t.mock.method(controller.signal, "addEventListener");
  const removeListener = t.mock.method(controller.signal, "removeEventListener");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Restore the spies before node:test resets the underlying fake timers.
  const setTimer = t.mock.method(globalThis, "setTimeout");
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  t.after(() => {
    setTimer.mock.restore();
    clearTimer.mock.restore();
  });
  const fetch = t.mock.method(globalThis, "fetch", (url: URL, options: RequestInit) => {
    assert.ok(url instanceof URL);
    assert.ok(options.signal);
    return respond(options.signal);
  });

  function assertCleanedUp() {
    const timer = setTimer.mock.calls[0];
    assert.ok(timer);
    assert.ok(clearTimer.mock.calls.some(({ arguments: [id] }) => id === timer.result));

    const listeners = addListener.mock.calls.filter(({ arguments: [type] }) => type === "abort");
    assert.ok(listeners.length > 0);
    for (const { arguments: [type, listener] } of listeners) {
      assert.ok(removeListener.mock.calls.some(
        ({ arguments: [removedType, removedListener] }) =>
          removedType === type && removedListener === listener,
      ));
    }
  }

  return { controller, fetch, setTimer, addListener, assertCleanedUp };
}

function waitForAbort<T>(signal: AbortSignal): Promise<T> {
  return new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("loads the bundled notice with restricted request options and cleans up", async (t) => {
  const { controller, fetch, assertCleanedUp } = setup(t, async () => new Response("notice text"));

  assert.equal(await loadNoticeText(controller.signal), "notice text");
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.ok(url instanceof URL);
  assert.ok(options);
  assert.equal(url.href, "https://rete.invalid/desktop/rete-package-notices.html");
  assert.equal(options.mode, "same-origin");
  assert.equal(options.redirect, "error");
  assert.equal(options.cache, "no-store");
  assert.equal(options.credentials, "omit");
  assert.notEqual(options.signal, controller.signal);
  assertCleanedUp();
  controller.abort();
  t.mock.timers.tick(10_000);
  assert.equal(options.signal?.aborted, false);
});

test("rejects an HTTP error without reading the body or retrying", async (t) => {
  const response = new Response("unavailable", { status: 503 });
  const readBody = t.mock.method(response, "text");
  const { controller, fetch, assertCleanedUp } = setup(t, async () => response);

  await assert.rejects(loadNoticeText(controller.signal));
  assert.equal(readBody.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 1);
  assertCleanedUp();
});

test("does not start an already aborted request", async (t) => {
  const { controller, fetch, setTimer, addListener } = setup(t, async () => new Response());

  controller.abort();
  await assert.rejects(loadNoticeText(controller.signal));
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(setTimer.mock.callCount(), 0);
  assert.equal(addListener.mock.callCount(), 0);
});

test("propagates caller abort to a pending fetch and cleans up", async (t) => {
  const { controller, fetch, assertCleanedUp } = setup(t, waitForAbort<Response>);

  const rejection = assert.rejects(loadNoticeText(controller.signal));
  assert.equal(fetch.mock.callCount(), 1);
  const [, options] = fetch.mock.calls[0].arguments;
  assert.ok(options);
  const requestSignal = options.signal;
  assert.equal(requestSignal?.aborted, false);
  controller.abort();
  assert.equal(requestSignal?.aborted, true);
  await rejection;
  assertCleanedUp();
});

test("uses one ten-second deadline across headers and body", async (t) => {
  let resolveHeaders!: (response: Response) => void;
  const headers = new Promise<Response>((resolve) => { resolveHeaders = resolve; });
  const { controller, fetch, assertCleanedUp } = setup(t, () => headers);
  const rejection = assert.rejects(loadNoticeText(controller.signal));
  const [, options] = fetch.mock.calls[0].arguments;
  assert.ok(options);
  const requestSignal = options.signal;
  assert.ok(requestSignal);

  const response = new Response();
  const readBody = t.mock.method(response, "text", () => waitForAbort<string>(requestSignal));
  t.mock.timers.tick(6_000);
  resolveHeaders(response);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readBody.mock.callCount(), 1);

  t.mock.timers.tick(3_999);
  assert.equal(requestSignal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(requestSignal.aborted, true);
  await rejection;
  assert.equal(controller.signal.aborted, false);
  assert.equal(fetch.mock.callCount(), 1);
  assertCleanedUp();
});
