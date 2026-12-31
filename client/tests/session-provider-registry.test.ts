import test from "node:test";
import assert from "node:assert/strict";
import { createSessionProviderRegistry } from "../src/lib/session-provider-registry.ts";

type Registry = ReturnType<typeof createSessionProviderRegistry>;
type RegistryStore = Parameters<typeof createSessionProviderRegistry>[0];
type RegisterSession = Parameters<Registry["register"]>[0];
type RegisterOptions = NonNullable<Parameters<Registry["register"]>[1]>;
type Listener = () => void;

function mockSession(id: string, qualityConnection = 21, transportEpoch = 7) {
  const listeners = new Set<Listener>();
  return {
    id, sid: 5, kind: "desktop", state: "live", mode: "desktop",
    viewOnly: false, viewOnlyPending: false, viewOnlyLocked: false,
    qualityConnection, transportEpoch,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit() { for (const listener of [...listeners]) listener(); },
    listenerCount() { return listeners.size; },
  };
}

function mockStore(initial: ReturnType<typeof mockSession>) {
  const state = {
    sessions: [initial] as unknown[],
    view: initial.id as unknown,
    parkedTabs: [] as unknown[],
    consoleHidden: false,
  };
  const listeners = new Set<Listener>();
  return {
    state,
    get: () => state,
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit() { for (const listener of [...listeners]) listener(); },
    listenerCount() { return listeners.size; },
  };
}

function registerOptions(session: ReturnType<typeof mockSession>, tag: string, disposed: { count: number }) {
  const ocr = { tag, service: "ocr" };
  const print = { tag, service: "print" };
  const access = {
    enabled: true, sessionEpoch: "1", platform: "web", direction: "upload", route: "relay",
    filePolicy: "allow", directions: { upload: true, download: false },
    negotiated: { independent: true, clipboard: false },
  };
  const services = {
    session, qualityConnection: session.qualityConnection, transportEpoch: session.transportEpoch, ocr, print,
  };
  const drop = {
    ...access, session, epoch: session.qualityConnection, transportEpoch: session.transportEpoch, access,
  };
  const options = {
    services: { ...services, getSnapshot: () => services, subscribe: () => () => {} },
    fileDrop: { ...drop, getSnapshot: () => drop, subscribe: () => () => {} },
    dispose: () => { disposed.count += 1; },
  } as unknown as RegisterOptions;
  return { ocr, print, access, options };
}

const asRecord = (value: unknown) => (value ?? null) as Record<string, unknown> | null;
const asGrant = (value: unknown) =>
  value as { session?: unknown; epoch?: unknown; transportEpoch?: unknown; access?: { platform?: unknown } } | undefined;

function setup() {
  const s = mockSession("s1");
  const store = mockStore(s);
  const registry = createSessionProviderRegistry(store as unknown as RegistryStore);
  const disposed = { count: 0 };
  return { s, store, registry, disposed, sessionArg: s as unknown as RegisterSession };
}

test("routes active services and fileDrop with the exact session object", () => {
  const { s, registry, disposed, sessionArg } = setup();
  const reg = registerOptions(s, "one", disposed);
  const unregister = registry.register(sessionArg, reg.options);

  const snapshot = asRecord(registry.services.getSnapshot());
  assert.ok(snapshot);
  assert.equal(snapshot.session, s);
  assert.equal(snapshot.qualityConnection, 21);
  assert.equal(snapshot.transportEpoch, 7);
  assert.equal(snapshot.ocr, reg.ocr);
  assert.equal(snapshot.print, reg.print);

  const grant = asGrant(registry.fileDrop.getSnapshot());
  assert.ok(grant);
  assert.equal(grant.session, s);
  assert.equal(grant.epoch, 21);
  assert.equal(grant.transportEpoch, 7);
  assert.equal(grant.access?.platform, "web");

  unregister();
  assert.equal(disposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  registry.dispose();
});

test("hides fileDrop while the console is hidden without disposing", () => {
  const { s, store, registry, disposed, sessionArg } = setup();
  registry.register(sessionArg, registerOptions(s, "one", disposed).options);
  assert.ok(registry.fileDrop.getSnapshot());

  store.state.consoleHidden = true;
  store.emit();
  assert.equal(registry.fileDrop.getSnapshot(), undefined);

  store.state.consoleHidden = false;
  store.emit();
  assert.equal(asGrant(registry.fileDrop.getSnapshot())?.session, s);
  assert.equal(disposed.count, 0);
  registry.dispose();
});

test("stale unregister after re-registering the same session keeps the replacement", () => {
  const { s, registry, sessionArg } = setup();
  const firstDisposed = { count: 0 };
  const secondDisposed = { count: 0 };
  const first = registerOptions(s, "first", firstDisposed);
  const second = registerOptions(s, "second", secondDisposed);
  const offFirst = registry.register(sessionArg, first.options);
  const offSecond = registry.register(sessionArg, second.options);

  assert.equal(firstDisposed.count, 1);
  assert.equal(secondDisposed.count, 0);
  assert.equal(asRecord(registry.services.getSnapshot())?.session, s);
  assert.equal(asRecord(registry.services.getSnapshot())?.print, second.print);
  assert.equal(asGrant(registry.fileDrop.getSnapshot())?.session, s);

  offFirst();
  assert.equal(secondDisposed.count, 0);
  assert.equal(asRecord(registry.services.getSnapshot())?.session, s);
  assert.equal(asRecord(registry.services.getSnapshot())?.print, second.print);
  assert.equal(asGrant(registry.fileDrop.getSnapshot())?.session, s);

  offSecond();
  assert.equal(secondDisposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  registry.dispose();
});

test("cleans up and disposes when the session transport epoch changes", () => {
  const { s, registry, disposed, sessionArg } = setup();
  registry.register(sessionArg, registerOptions(s, "one", disposed).options);
  assert.ok(registry.services.getSnapshot());
  assert.ok(registry.fileDrop.getSnapshot());
  let servicesChanges = 0;
  let dropChanges = 0;
  const offServices = registry.services.subscribe(() => { servicesChanges += 1; });
  const offDrop = registry.fileDrop.subscribe(() => { dropChanges += 1; });

  s.transportEpoch = 8;
  s.emit();

  assert.equal(disposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  assert.ok(servicesChanges + dropChanges > 0);
  offServices();
  offDrop();
  registry.dispose();
});

test("dispose releases the registration and all store and session subscriptions", () => {
  const { s, store, registry, disposed, sessionArg } = setup();
  registry.register(sessionArg, registerOptions(s, "one", disposed).options);
  let dropChanges = 0;
  let servicesChanges = 0;
  const offDrop = registry.fileDrop.subscribe(() => { dropChanges += 1; });
  const offServices = registry.services.subscribe(() => { servicesChanges += 1; });

  assert.ok(store.listenerCount() >= 1);
  assert.ok(s.listenerCount() >= 1);

  store.state.consoleHidden = true;
  store.emit();
  assert.ok(dropChanges >= 1);
  const dropCount = dropChanges;
  const serviceCount = servicesChanges;
  offDrop();
  offServices();

  store.state.consoleHidden = false;
  store.emit();
  assert.equal(dropChanges, dropCount);
  assert.equal(servicesChanges, serviceCount);

  registry.dispose();
  assert.equal(disposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  assert.equal(store.listenerCount(), 0);
  assert.equal(s.listenerCount(), 0);
});

test("sid-only change retires the registration and clears the old grant", () => {
  const { s, registry, disposed, sessionArg } = setup();
  const reg = registerOptions(s, "one", disposed);
  registry.register(sessionArg, reg.options);
  assert.ok(registry.services.getSnapshot());
  assert.ok(asGrant(registry.fileDrop.getSnapshot()));

  s.sid = 6;
  s.emit();

  assert.equal(disposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  registry.dispose();
});

test("removing the session from the store retires once and does not recover on reinsertion", () => {
  const { s, store, registry, disposed, sessionArg } = setup();
  registry.register(sessionArg, registerOptions(s, "one", disposed).options);
  assert.ok(registry.fileDrop.getSnapshot());

  store.state.sessions = [];
  store.emit();

  assert.equal(disposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);

  store.state.sessions = [s];
  store.emit();

  assert.equal(disposed.count, 1);
  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  registry.dispose();
});

test("provider subscribe failure leaves no grant and releases the registration once", () => {
  const { s, registry, disposed, sessionArg } = setup();
  const reg = registerOptions(s, "one", disposed);
  const services = (reg.options as unknown as { services: { subscribe: () => () => void } }).services;
  services.subscribe = () => { throw new Error("provider subscribe failed"); };
  const unregister = registry.register(sessionArg, reg.options);
  const offDrop = registry.fileDrop.subscribe(() => {});
  const offServices = registry.services.subscribe(() => {});

  assert.equal(registry.services.getSnapshot(), null);
  assert.equal(registry.fileDrop.getSnapshot(), undefined);
  assert.equal(disposed.count, 1);

  offDrop();
  offServices();
  unregister();
  assert.equal(disposed.count, 1);
  registry.dispose();
});
