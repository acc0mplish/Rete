import assert from "node:assert/strict";
import { test } from "node:test";
import { createAppLockController } from "../src/lib/appLockController.ts";
import { createOtpLockSubscription } from "../src/lib/otpLockSubscription.ts";

function fixture() {
  const attempts: Array<{
    event: () => void;
    resolve: (stop: () => void) => void;
    reject: () => void;
  }> = [];
  let checks = 0;
  const controller = createAppLockController({
    moduleEnabled: true, userIdleMs: null, orgMaxIdleMs: 1000,
    verifierReady: true, recoveryReady: true,
  }, (): Promise<boolean> => gate.verify(async () => { checks++; return true; }),
  async () => {}, () => 0);
  const gate = createOtpLockSubscription((name, event) => {
    assert.equal(name, "rete-otp-lock");
    return new Promise((resolve, reject) => attempts.push({ event, resolve, reject }));
  }, controller.hide);
  return { gate, attempts, controller, checks: () => checks };
}

test("failed subscription blocks verification until one explicit retry succeeds", async () => {
  const { gate, attempts, controller, checks } = fixture();
  const stop = gate.mount();
  await controller.unlock();
  attempts[0].reject();
  await Promise.resolve();
  assert.equal(gate.getSnapshot(), "failed");
  await controller.unlock();
  assert.equal(checks(), 0);
  assert.equal(controller.canRender(), false);
  gate.retry();
  gate.retry();
  assert.equal(attempts.length, 2);
  assert.equal(gate.getSnapshot(), "pending");
  await controller.unlock();
  assert.equal(checks(), 0);
  attempts[1].resolve(() => {});
  await Promise.resolve();
  assert.equal(gate.getSnapshot(), "ready");
  assert.equal(controller.canRender(), false);
  await controller.unlock();
  assert.equal(controller.canRender(), true);
  attempts[0].event();
  assert.equal(controller.canRender(), true);
  attempts[1].event();
  assert.equal(controller.canRender(), false);
  stop();
  gate.retry();
  assert.equal(attempts.length, 2);
});

test("StrictMode cleanup invalidates late listeners and in-flight reauthentication", async () => {
  const { gate, attempts, controller, checks } = fixture();
  let disposed = 0;
  const stop = () => { disposed++; };
  gate.mount()();
  const cleanup = gate.mount();
  attempts[0].resolve(stop);
  await Promise.resolve();
  assert.equal(disposed, 1);
  assert.equal(gate.getSnapshot(), "pending");
  await controller.unlock();
  assert.equal(checks(), 0);
  attempts[1].resolve(stop);
  await Promise.resolve();
  const pending = controller.unlock();
  assert.equal(checks(), 1);
  cleanup();
  const finish = gate.mount();
  await pending;
  assert.equal(controller.canRender(), false);
  assert.equal(gate.getSnapshot(), "pending");
  attempts[2].resolve(stop);
  await Promise.resolve();
  await controller.unlock();
  attempts[1].event();
  assert.equal(controller.canRender(), true);
  finish();
  assert.equal(disposed, 3);
  assert.equal(controller.canRender(), false);
  assert.equal(gate.getSnapshot(), "pending");
});

test("timeout permits retry and late success cannot revive the expired attempt", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { gate, attempts } = fixture();
  const cleanup = gate.mount();
  t.mock.timers.tick(3000);
  assert.equal(gate.getSnapshot(), "failed");
  gate.retry();
  let disposed = false;
  attempts[0].resolve(() => { disposed = true; });
  await Promise.resolve();
  assert.equal(disposed, true);
  assert.equal(gate.getSnapshot(), "pending");
  attempts[1].reject();
  await Promise.resolve();
  assert.equal(gate.getSnapshot(), "failed");
  cleanup();
});

test("synchronous registration errors also fail closed", async () => {
  const gate = createOtpLockSubscription(() => { throw Error(); }, () => {});
  const cleanup = gate.mount();
  assert.equal(gate.getSnapshot(), "failed");
  assert.equal(await gate.verify(async () => true), false);
  cleanup();
});

test("OTP-managed first render exposes neither controller actions nor private content", async () => {
  const { createTestServer } = await import("./vite-test-cache.ts");
  const { default: react } = await import("@vitejs/plugin-react");
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { fileURLToPath } = await import("node:url");
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    define: { "import.meta.env.RETE_DESKTOP": "true", __RETE_OTP_POLICY__: '"allow"' },
    plugins: [react(), {
      name: "lock-ssr-language",
      transform(source, id) {
        if (id.endsWith("/lib/i18n.ts")) {
          return source.replaceAll("useSyncExternalStore(subscribe, getLang)",
            "useSyncExternalStore(subscribe, getLang, getLang)");
        }
      },
    }],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const view = await vite.ssrLoadModule("/src/components/ManagedAppLock.tsx");
    const html = renderToStaticMarkup(createElement(view.default, {
      idleMs: 1000, children: "private-content",
    }));
    assert.match(html, /app-lock-screen/);
    assert.doesNotMatch(html, /private-content|<button/);
  } finally {
    await vite.close();
  }
});
