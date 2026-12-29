import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/OtpPolicyStatus.tsx";
import type * as LockContext from "../src/components/otpLockContext.ts";
import { createAppLockController } from "../src/lib/appLockController.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;
let lockContext: typeof LockContext;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react(), {
      name: "synthetic-otp-interaction",
      enforce: "pre",
      transform(source, id) {
        if (!id.endsWith("/OtpPolicyStatus.tsx?interaction")) return;
        return source.replace(/import .* from "(react|@tauri-apps\/api\/core)";/g, "") + `
          let useState, useContext, useSyncExternalStore, useLayoutEffect, useRef, invoke;
          export function inject(hooks) {
            ({ useState, useContext, useSyncExternalStore, useLayoutEffect, useRef, invoke } = hooks);
          }
        `;
      },
    }],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/OtpPolicyStatus.tsx") as typeof View;
  lockContext = await vite.ssrLoadModule("/src/components/otpLockContext.ts") as typeof LockContext;
});

after(async () => {
  await vite?.close();
});

function managedLock(now = () => 0) {
  return createAppLockController({
    moduleEnabled: true,
    userIdleMs: null,
    orgMaxIdleMs: 1_000,
    verifierReady: true,
    recoveryReady: true,
  }, async () => true, async () => {}, now);
}

function render(controller: ReturnType<typeof managedLock>, lang: "ko" | "en", policy: "allow" | "deny") {
  return renderToStaticMarkup(createElement(
    lockContext.OtpLockContext.Provider,
    { value: controller },
    createElement(view.default, { lang, policy }),
  ));
}

const actions = ["register", "display"] as const;
const disabled = /\sdisabled(?=\s|=|>)/;

function actionTag(html: string, action: typeof actions[number]) {
  return html.match(new RegExp(`<[a-z][^>]*\\sdata-testid="otp-panel-${action}"[^>]*>`, "i"))?.[0];
}

function assertEnabledAction(html: string, action: typeof actions[number], label: RegExp) {
  const tag = actionTag(html, action);
  assert.ok(tag, `Missing OTP ${action} action`);
  assert.match(tag, /^<button\b/);
  assert.doesNotMatch(tag, disabled);
  assert.doesNotMatch(tag, /\saria-disabled="true"/);
  const start = html.indexOf(tag) + tag.length;
  const end = html.indexOf("</button>", start);
  assert.ok(end >= start, `Missing closing tag for OTP ${action} action`);
  assert.match(html.slice(start, end).replace(/<[^>]+>/g, ""), label);
}

function assertGated(html: string) {
  assert.match(html, /data-testid="otp-panel-lock"/);
  for (const action of actions) {
    const tag = actionTag(html, action);
    if (tag) {
      assert.match(tag, /^<button\b/);
      assert.match(tag, disabled, `Locked OTP ${action} action must be disabled`);
    }
  }
}

for (const [lang, title, registerLabel, displayLabel, denied] of [
  ["ko", /로컬 OTP/, /등록/, /코드/, /등록[^<]*금지/],
  ["en", /local OTP/i, /register/i, /code/i, /prohibits registration|registration[^<]*(?:prohibited|disabled|not allowed)/i],
] as const) {
  test(`managed OTP allow offers registration and code display in ${lang}`, async () => {
    const controller = managedLock();
    await controller.unlock();
    assert.equal(controller.canRender(), true);

    const html = render(controller, lang, "allow");
    assert.match(html, /data-testid="otp-policy-status"/);
    assert.match(html, title);
    assertEnabledAction(html, "register", registerLabel);
    assertEnabledAction(html, "display", displayLabel);
    assert.doesNotMatch(html, /data-testid="otp-panel-lock"/);
  });

  test(`managed OTP deny offers only existing code display in ${lang}`, async () => {
    const controller = managedLock();
    await controller.unlock();
    assert.equal(controller.canRender(), true);

    const html = render(controller, lang, "deny");
    assert.match(html, /data-testid="otp-policy-status"/);
    assert.match(html, title);
    assert.match(html, denied);
    assertEnabledAction(html, "display", displayLabel);
    assert.doesNotMatch(html, /data-testid="otp-panel-register"/);
  });
}

test("managed OTP gates both policies while locked or past the idle deadline", async () => {
  let now = 100;
  const controller = managedLock(() => now);
  for (const policy of ["allow", "deny"] as const) {
    assertGated(render(controller, "en", policy));
  }

  await controller.unlock();
  const open = controller.getSnapshot();
  assert.equal(open.phase, "open");
  now = open.deadline;
  assert.equal(controller.canRender(), false);
  for (const policy of ["allow", "deny"] as const) {
    assertGated(render(controller, "en", policy));
  }
});

test("native failure keeps a trusted re-lock action through activity and clears on reauth", async () => {
  const panel = await vite!.ssrLoadModule("/src/components/OtpPolicyStatus.tsx?interaction");
  let now = 0;
  const lock = managedLock(() => now);
  await lock.unlock();
  const values: unknown[] = [];
  let index = 0;
  let cleanup: (() => void) | undefined;
  let response = Promise.withResolvers<void>();
  panel.inject({
    useContext: () => lock,
    useSyncExternalStore: lock.getSnapshot,
    useState(initial: unknown) {
      const slot = index++;
      return [values[slot] ?? initial, (value: unknown) => { values[slot] = value; }];
    },
    useRef: () => values[index++] ??= { current: null },
    useLayoutEffect(effect: () => () => void) { cleanup ??= effect(); },
    invoke: () => response.promise,
  });
  function draw() {
    index = 0;
    return panel.default({ lang: "en", policy: "deny" });
  }
  function button(tree: any, action: string): any {
    if (tree?.props?.["data-testid"] === "otp-panel-" + action) return tree.props;
    return [tree?.props?.children].flat().filter(Boolean)
      .map(child => button(child, action)).find(Boolean);
  }
  button(draw(), "display").onClick();
  now++;
  lock.activity();
  response.reject(new Error("synthetic failure"));
  await new Promise(resolve => setImmediate(resolve));
  now++;
  lock.activity();
  const tree = draw();
  assert.match(renderToStaticMarkup(tree), /Could not open the OTP panel/);
  const retry = button(tree, "lock");
  assert.equal(retry.disabled, false);
  assert.equal(retry.children, "Verify again");
  retry.onClick({ nativeEvent: { isTrusted: false } });
  assert.equal(lock.canRender(), true);
  retry.onClick({ nativeEvent: { isTrusted: true } });
  assert.equal(lock.canRender(), false);
  await lock.unlock();
  assert.equal(button(draw(), "lock"), undefined);
  response = Promise.withResolvers<void>();
  button(draw(), "display").onClick();
  lock.hide();
  await lock.unlock();
  response.reject(new Error("stale failure"));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button(draw(), "lock"), undefined);
  assert.equal(button(draw(), "display").disabled, false);
  cleanup?.();
});
