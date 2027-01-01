import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { createRemotePowerProvider } from "../src/lib/remote-power-provider.ts";
import { composeSessionServices } from "../src/lib/session-services.ts";
import { remotePowerControlState } from "../src/lib/session-power-scope.ts";
import type { SessionPowerScope } from "../src/lib/session-power-policy.ts";

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));
const settle = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise<void>(resolve => setImmediate(resolve));
};

const consoleSource = readFileSync(new URL("../src/lib/console.ts", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "");
const consoleScript = stripTypeScriptTypes(consoleSource)
  .replace(/\bexport\s+/g, "")
  .replace(/import\.meta\.env\.DEV/g, "false")
  .replace(/import\.meta\.env\.RETE_REGION_CAPTURE_INCLUDED/g, "false")
  .replace(/import\.meta\.env\.VITE_RETE_SCREEN_OCR/g, "false")
  .replace(/import\.meta\.env\.VITE_RETE_LOCAL_PRINT/g, "false")
  + "\nConsoleLink";
const ConsoleLink = vm.runInNewContext(consoleScript, {
  createRemotePowerProvider,
  composeSessionServices,
  createSessionFileDropBinding: () => ({ getSnapshot: () => undefined, subscribe: () => () => {} }),
  createSessionWatermarkProvider: () => ({ getSnapshot: () => null, subscribe: () => () => {} }),
});

function makeSession(options: { failRelease?: number } = {}) {
  const listeners = new Set<() => void>();
  const acquisitions: SessionPowerScope[] = [];
  const releases: Array<{ scope: SessionPowerScope; leaseId: string }> = [];
  let releaseFailures = options.failRelease ?? 0;
  let hostPower: unknown = null;
  const session: any = {
    id: "host-power-session",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    closedReason: null,
    sid: 7,
    qualityConnection: 3,
    transportEpoch: 2,
    fileTransfer: null,
    stats: { direct: true },
    get hostPower() { return hostPower; },
    set hostPower(value: unknown) { hostPower = value; },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify() { for (const listener of [...listeners]) listener(); },
    async acquireHostPower(scope: SessionPowerScope) {
      acquisitions.push(scope);
      return { leaseId: `lease-${acquisitions.length}` };
    },
    async releaseHostPower(lease: { scope: SessionPowerScope; leaseId: string }) {
      releases.push(lease);
      if (releaseFailures > 0) {
        releaseFailures -= 1;
        throw new Error("synthetic release failure");
      }
    },
    listeners, acquisitions, releases,
  };
  return session;
}

function allowedState(session: any, overrides: Record<string, unknown> = {}) {
  return {
    scope: {
      ownerId: "owner",
      sessionId: session.id,
      deviceId: "host",
      connectionEpoch: session.transportEpoch,
    },
    access: "allowed",
    hostPlatform: "Macos",
    negotiatedSleepHold: true,
    hostPower: { percent: 42, state: "charging" },
    ...overrides,
  };
}

function makeLink(channel: { sid: number } = { sid: 7 }) {
  const link = Object.assign(Object.create(ConsoleLink.prototype), {
    kind: "desktop",
    connected: true,
    disposed: false,
    chans: new Map([[1, channel]]),
    local: [],
    transportEpoch: 2,
  });
  return { link, channel };
}

function controllerFor(session: any, providers: any) {
  return providers.services?.getSnapshot()?.powerOwner?.getSnapshot()?.controllerFor(session);
}

test("ConsoleLink.sessionProviders binds exact live host power state and releases on dispose", async () => {
  const session = makeSession();
  const { link } = makeLink();
  const state = allowedState(session);
  session.hostPower = state;

  const providers = link.sessionProviders(session);
  assert.ok(providers);
  assert.ok(providers.services);
  const snapshot = providers.services.getSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.session, session);
  assert.equal(snapshot.qualityConnection, 3);
  assert.equal(snapshot.transportEpoch, 2);
  assert.ok(snapshot.powerOwner);
  const controller = controllerFor(session, providers);
  assert.ok(controller);
  assert.deepEqual(plain(controller.getSnapshot()), {
    availability: "allowed",
    phase: "idle",
    hostPower: { percent: 42, state: "charging" },
  });
  assert.equal(remotePowerControlState(controller.getSnapshot()).requestEnabled, true);

  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");
  assert.deepEqual(plain(session.acquisitions), [plain(state.scope)]);
  await controller.cancel();
  assert.deepEqual(plain(session.releases), [{ scope: plain(state.scope), leaseId: "lease-1" }]);
  assert.equal(controller.getSnapshot().phase, "idle");

  providers.dispose?.();
  await settle();
  assert.equal(controller.getSnapshot().availability, "disconnected");
  assert.equal(session.listeners.size, 0);
});

test("live host power updates follow the session and withdraw when state disappears", async () => {
  const session = makeSession();
  const { link } = makeLink();
  session.hostPower = allowedState(session);
  const providers = link.sessionProviders(session);
  assert.ok(providers);
  const controller = controllerFor(session, providers);
  assert.ok(controller);
  assert.equal(controller.getSnapshot().availability, "allowed");

  session.hostPower = allowedState(session, {
    access: "revoked",
    hostPower: { percent: 91, state: "battery" },
  });
  session.notify();
  await settle();
  assert.deepEqual(controller.getSnapshot(), {
    availability: "revoked",
    phase: "idle",
    hostPower: undefined,
  });

  session.hostPower = null;
  session.notify();
  await settle();
  assert.equal(providers.services?.getSnapshot(), null);
  assert.equal(controller.getSnapshot().availability, "disconnected");
  providers.dispose?.();
  await settle();
  assert.equal(session.listeners.size, 0);
});

test("missing, mismatched and ungranted host power consent stays unbound", async () => {
  const session = makeSession();
  const { link } = makeLink();
  const providers = link.sessionProviders(session);
  assert.ok(providers?.services);
  assert.equal(providers.services.getSnapshot(), null);

  session.hostPower = allowedState(session, {
    scope: { ownerId: "owner", sessionId: "other", deviceId: "host", connectionEpoch: 2 },
  });
  session.notify();
  await settle();
  assert.equal(providers.services.getSnapshot(), null);

  session.hostPower = allowedState(session, {
    scope: { ownerId: "owner", sessionId: session.id, deviceId: "host", connectionEpoch: 9 },
  });
  session.notify();
  await settle();
  assert.equal(providers.services.getSnapshot(), null);

  const scope = { ownerId: "owner", sessionId: session.id, deviceId: "host", connectionEpoch: 2 };
  session.hostPower = { ...allowedState(session), consent: { granted: false, scope } };
  session.notify();
  await settle();
  assert.equal(providers.services.getSnapshot(), null);
  assert.deepEqual(plain(session.acquisitions), []);

  session.hostPower = allowedState(session);
  session.notify();
  const controller = controllerFor(session, providers);
  assert.ok(controller);
  await controller.request();
  assert.equal(session.acquisitions.length, 1);
  providers.dispose?.();
  await settle();
});

test("identity and channel changes withdraw the live host power binding", async () => {
  const mutations: Array<[string, (f: { session: any; link: any }) => void]> = [
    ["qualityConnection", (f) => { f.session.qualityConnection = 4; }],
    ["transportEpoch", (f) => { f.session.transportEpoch = 3; }],
    ["sid", (f) => { f.session.sid = 8; }],
    ["channel replaced", (f) => { f.link.chans.set(1, { sid: 7 }); }],
    ["channel removed", (f) => { f.link.chans.delete(1); }],
    ["kind", (f) => { f.session.kind = "web"; }],
    ["mode", (f) => { f.session.mode = "viewOnly"; }],
    ["closedReason", (f) => { f.session.closedReason = { kind: "serverLost" }; }],
    ["state", (f) => { f.session.state = "closed"; }],
  ];
  for (const [name, mutate] of mutations) {
    const session = makeSession();
    const { link } = makeLink();
    const state = allowedState(session);
    session.hostPower = state;
    const providers = link.sessionProviders(session);
    assert.ok(providers);
    const controller = controllerFor(session, providers);
    assert.ok(controller, name);
    await controller.request();
    assert.equal(controller.getSnapshot().phase, "held", name);
    mutate({ session, link });
    session.notify();
    await settle();
    assert.deepEqual(plain(session.releases), [{ scope: plain(state.scope), leaseId: "lease-1" }], name);
    assert.equal(providers.services?.getSnapshot(), null, name);
    assert.equal(controller.getSnapshot().availability, "disconnected", name);
    providers.dispose?.();
    await settle();
  }
});

test("dispose stops once and retries a failed lease release exactly once", async () => {
  const session = makeSession({ failRelease: 1 });
  const { link } = makeLink();
  session.hostPower = allowedState(session);
  const providers = link.sessionProviders(session);
  assert.ok(providers);
  const controller = controllerFor(session, providers);
  assert.ok(controller);
  await controller.request();
  assert.equal(controller.getSnapshot().phase, "held");

  providers.dispose?.();
  providers.dispose?.();
  await settle();
  assert.deepEqual(plain(session.releases).map((receipt: any) => receipt.leaseId), ["lease-1", "lease-1"]);
  assert.equal(controller.getSnapshot().phase, "idle");
  assert.equal(controller.getSnapshot().availability, "disconnected");
  assert.equal(session.listeners.size, 0);
});

test("skips the host power provider when the session lacks power methods", async () => {
  const session = makeSession();
  const { link } = makeLink();
  session.hostPower = allowedState(session);
  delete session.acquireHostPower;
  const missingAcquire = link.sessionProviders(session);
  assert.ok(missingAcquire);
  assert.equal(missingAcquire.services?.getSnapshot(), null);

  const releaseMissing = makeSession();
  const second = makeLink();
  releaseMissing.hostPower = allowedState(releaseMissing);
  delete releaseMissing.releaseHostPower;
  const providers = second.link.sessionProviders(releaseMissing);
  assert.ok(providers);
  assert.equal(providers.services?.getSnapshot(), null);
  assert.equal(providers.dispose, undefined);
});
