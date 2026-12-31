import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type * as View from "../src/components/SessionPeripherals.tsx";
import {
  createSessionPeripheralProvider,
  selectSessionPeripheral,
} from "../src/lib/session-peripheral.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let view: typeof View;

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    plugins: [react()],
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/SessionPeripherals.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

function fixture(peripheral: unknown) {
  const listeners = new Set<() => void>();
  const session = {
    kind: "desktop",
    state: "live",
    mode: "desktop",
    closedReason: null as unknown,
    sid: 7,
    qualityConnection: 1,
    transportEpoch: 2,
    peripheral,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { session, emit: () => { for (const listener of [...listeners]) listener(); } };
}

const validState = {
  "media.mic": { module: "media.mic", approval: "pending", occupancy: "free", revoked: false },
  "media.camera": { module: "media.camera", approval: "approved", occupancy: "self", revoked: false },
  "input.gamepad": { module: "input.gamepad", approval: "denied", occupancy: "other", revoked: false },
};

test("session peripheral provider requires live desktop connection and fails closed", () => {
  const { session } = fixture(null);
  const provider = createSessionPeripheralProvider(session as never);
  assert.equal(provider.getSnapshot(), null);
  assert.equal(selectSessionPeripheral(session as never, provider.getSnapshot()), null);

  session.peripheral = { "media.mic": { module: "media.mic", approval: "approved", occupancy: "free", revoked: false } };
  assert.ok(provider.getSnapshot());
  // Malformed entries fail closed instead of keeping a stale device list.
  for (const malformed of [
    { "media.mic": { module: "media.mic", approval: "bogus", occupancy: "free", revoked: false } },
    { "media.mic": { module: "media.camera", approval: "approved", occupancy: "free", revoked: false } },
    { "media.mic": { module: "media.mic", approval: "approved", occupancy: "self", revoked: "no" } },
    { "media.unknown": { module: "media.unknown", approval: "approved", occupancy: "free", revoked: false } },
  ]) {
    session.peripheral = malformed;
    assert.equal(provider.getSnapshot(), null, JSON.stringify(malformed));
  }

  session.peripheral = validState;
  const snapshot = provider.getSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.session, session);
  assert.equal(snapshot.qualityConnection, 1);
  assert.equal(snapshot.transportEpoch, 2);
  assert.deepEqual(snapshot.devices.map((d) => [d.module, d.kind, d.approval, d.occupancy]), [
    ["media.mic", "microphone", "pending", "free"],
    ["media.camera", "camera", "approved", "self"],
    ["input.gamepad", "peripheral", "denied", "other"],
  ]);
  assert.equal(provider.getSnapshot(), snapshot, "unchanged state keeps snapshot identity");
  session.peripheral = { ...validState };
  assert.notEqual(provider.getSnapshot(), snapshot, "changed state produces a new snapshot");
  assert.ok(selectSessionPeripheral(session as never, provider.getSnapshot()));

  // Connection identity or session liveness changes reject stale snapshots.
  session.qualityConnection = 2;
  assert.equal(selectSessionPeripheral(session as never, snapshot), null);
  session.qualityConnection = 1;
  session.transportEpoch = 3;
  assert.equal(selectSessionPeripheral(session as never, snapshot), null);
  session.transportEpoch = 2;
  session.state = "closed";
  assert.equal(provider.getSnapshot(), null);
  assert.equal(selectSessionPeripheral(session as never, snapshot), null);
  session.state = "live";
  session.mode = "viewOnly";
  assert.equal(provider.getSnapshot(), null);
});

test("real session peripheral surface shows request, approval, denial, expiry, revocation and occupancy", () => {
  const { session } = fixture(validState);
  const snapshot = createSessionPeripheralProvider(session as never).getSnapshot();
  assert.ok(snapshot);
  const en = renderToStaticMarkup(createElement(view.default, { lang: "en", snapshot }));
  assert.match(en, /data-testid="session-peripheral-status"/);
  assert.match(en, /data-testid="session-peripheral-mic"[^>]*data-approval="pending"[^>]*data-occupancy="free"/);
  assert.match(en, /data-testid="session-peripheral-camera"[^>]*data-approval="approved"[^>]*data-occupancy="self"/);
  assert.match(en, /data-testid="session-peripheral-gamepad"[^>]*data-approval="denied"[^>]*data-occupancy="other"/);
  assert.match(en, /Approval requested/);
  assert.match(en, /In use/);
  assert.match(en, /Busy \(another session\)/);
  assert.doesNotMatch(en, /Synthetic/);

  const ko = renderToStaticMarkup(createElement(view.default, { lang: "ko", snapshot }));
  assert.match(ko, /승인 요청됨/);
  assert.match(ko, /사용 중/);
  assert.match(ko, /다른 세션에서 사용 중/);

  const expired = fixture({
    "media.mic": { module: "media.mic", approval: "expired", occupancy: "free", revoked: false },
    "media.camera": { module: "media.camera", approval: "revoked", occupancy: "free", revoked: true },
  });
  const expiredSnapshot = createSessionPeripheralProvider(expired.session as never).getSnapshot();
  assert.ok(expiredSnapshot);
  const expiredMarkup = renderToStaticMarkup(createElement(view.default, { lang: "en", snapshot: expiredSnapshot }));
  assert.match(expiredMarkup, /Expired/);
  assert.match(expiredMarkup, /Approval revoked/);
  assert.match(expiredMarkup, /Returned/);
  assert.match(expiredMarkup, /data-revoked="true"/);

  assert.equal(renderToStaticMarkup(createElement(view.default, { lang: "en", snapshot: null })), "");
});
