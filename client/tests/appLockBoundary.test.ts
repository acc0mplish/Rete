import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as Boundary from "../src/components/AppLockBoundary.tsx";
import type * as Controller from "../src/lib/appLockController.ts";
import type { LockInputs } from "../src/lib/appLockPolicy.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let boundary: typeof Boundary;
let controls: typeof Controller;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  boundary = await vite.ssrLoadModule("/src/components/AppLockBoundary.tsx") as typeof Boundary;
  controls = await vite.ssrLoadModule("/src/lib/appLockController.ts") as typeof Controller;
});

after(async () => {
  await vite?.close();
});

const armed: LockInputs = {
  moduleEnabled: true,
  userIdleMs: 1_000,
  orgMaxIdleMs: null,
  verifierReady: true,
  recoveryReady: true,
};

const privateText = "private-address-book private-history private-quick-tools";
const lockScreen = /data-testid="app-lock-screen"/;

function render(
  controller: ReturnType<typeof Controller.createAppLockController>,
  lang: "ko" | "en",
  visible: boolean,
): string {
  let childRenders = 0;
  function PrivateHome() {
    childRenders += 1;
    return createElement("main", null, privateText);
  }

  const html = renderToStaticMarkup(createElement(boundary.AppLockBoundary, {
    controller,
    lang,
    children: createElement(PrivateHome),
  }));

  assert.equal(childRenders, visible ? 1 : 0);
  if (visible) {
    assert.ok(html.includes(privateText));
    assert.doesNotMatch(html, lockScreen);
  } else {
    assert.doesNotMatch(html, /private-(?:address-book|history|quick-tools)/);
    assert.match(html, lockScreen);
  }
  return html;
}

function button(html: string, action: "unlock" | "recover") {
  return [...html.matchAll(/<button\b[^>]*>/g)]
    .map(([tag]) => tag)
    .find((tag) => tag.includes(`data-testid="app-lock-${action}"`));
}

const disabled = /\sdisabled(?=\s|=|>)/;

test("off reveals the private home while a blocked policy hides it", () => {
  const verify = async () => assert.fail("Verifier must not run during render");
  const recover = async () => assert.fail("Recovery must not run during render");
  const off = controls.createAppLockController({ ...armed, moduleEnabled: false }, verify, recover, () => 0);
  render(off, "en", true);

  const blocked = controls.createAppLockController({ ...armed, verifierReady: false }, verify, recover, () => 0);
  for (const [lang, admin] of [["ko", /관리자/], ["en", /admin/i]] as const) {
    const html = render(blocked, lang, false);
    assert.match(html, admin);
    assert.doesNotMatch(html, /Ctrl\+Shift\+L/);
    for (const action of ["unlock", "recover"] as const) {
      const tag = button(html, action);
      if (tag) assert.match(tag, disabled);
    }
  }
});

test("locked screen localizes its title and offers unlock and recovery in both languages", () => {
  const controller = controls.createAppLockController(armed, async () => false, async () => {}, () => 0);
  for (const [lang, title] of [["ko", "앱 잠김"], ["en", "App locked"]] as const) {
    const html = render(controller, lang, false);
    const heading = html.match(/<h[1-6]\b[^>]*>(.*?)<\/h[1-6]>/s);
    assert.ok(heading, `Missing lock screen heading in ${lang}`);
    assert.equal(heading[1], title);
    const hint = html.match(/<p\b[^>]*>([^<]*Ctrl\+Shift\+L[^<]*)<\/p>/)?.[1];
    assert.ok(hint, `Missing quick-lock hint in ${lang}`);
    assert.match(hint, lang === "ko" ? /이 창/ : /this window/i);
    assert.match(hint, lang === "ko" ? /즉시 숨/ : /hide.*immediately/i);
    assert.match(hint, lang === "ko" ? /다시.*본인 확인|본인 확인.*다시/ : /verif\w*.*again|again.*verif/i);
    for (const action of ["unlock", "recover"] as const) {
      const tag = button(html, action);
      assert.ok(tag, `Missing ${action} button in ${lang}`);
      assert.match(tag, /\btype="button"/);
      assert.doesNotMatch(tag, disabled);
    }
  }
});

test("verification pending and failure hide private content, success reveals it until relock", async () => {
  let completeVerification: (verified: boolean) => void = () => assert.fail("Verification did not start");
  const controller = controls.createAppLockController(
    armed,
    () => new Promise<boolean>((resolve) => { completeVerification = resolve; }),
    async () => {},
    () => 0,
  );

  const rejected = controller.unlock();
  const pending = render(controller, "en", false);
  const unlock = button(pending, "unlock");
  assert.ok(unlock);
  assert.match(unlock, disabled);
  completeVerification(false);
  await rejected;
  const retry = button(render(controller, "en", false), "unlock");
  assert.ok(retry);
  assert.doesNotMatch(retry, disabled);

  const accepted = controller.unlock();
  completeVerification(true);
  await accepted;
  render(controller, "en", true);
  controller.hide();
  render(controller, "en", false);
});

test("hidden documents suppress open children before effects but preserve off and document-free SSR", async () => {
  const verify = async () => true;
  const recover = async () => {};
  const open = controls.createAppLockController(armed, verify, recover, () => 0);
  const off = controls.createAppLockController({ ...armed, moduleEnabled: false }, verify, recover, () => 0);
  await open.unlock();
  assert.equal(open.getSnapshot().phase, "open");

  const original = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    Object.defineProperty(globalThis, "document", { configurable: true, value: { hidden: true } });
    render(open, "en", false);
    render(off, "en", true);

    Reflect.deleteProperty(globalThis, "document");
    render(open, "en", true);
  } finally {
    if (original) Object.defineProperty(globalThis, "document", original);
    else Reflect.deleteProperty(globalThis, "document");
  }
});

test("SSR hides private content at the idle deadline before a timer or tick relocks it", async () => {
  let now = 100;
  const controller = controls.createAppLockController(armed, async () => true, async () => {}, () => now);

  await controller.unlock();
  const open = controller.getSnapshot();
  assert.equal(open.phase, "open");
  render(controller, "en", true);

  now = open.deadline;
  render(controller, "en", false);
});
