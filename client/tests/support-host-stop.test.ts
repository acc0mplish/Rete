import test from "node:test";
import assert from "node:assert/strict";
import type * as SupportTicketModule from "../src/lib/supportTicket.ts";

type SupportModule = typeof SupportTicketModule;

const KEY_STORAGE = "rete.support.ticket.key.v1";
const AUX_STORAGE = "rete.support.ticket.host-stop.v1";

type StorageControls = {
  failGet: boolean;
  failSet: boolean;
  failRemove: boolean;
};

function createStorage(initial?: Partial<StorageControls>) {
  const controls: StorageControls = {
    failGet: initial?.failGet ?? false,
    failSet: initial?.failSet ?? false,
    failRemove: initial?.failRemove ?? false,
  };
  const data = new Map<string, string>();
  const store = {
    get length(): number {
      return data.size;
    },
    key(index: number): string | null {
      return Array.from(data.keys())[index] ?? null;
    },
    getItem(key: string): string | null {
      if (controls.failGet) throw new Error("getItem failed");
      const value = data.get(key);
      return value === undefined ? null : value;
    },
    setItem(key: string, value: string): void {
      if (controls.failSet) throw new Error("setItem failed");
      data.set(key, String(value));
    },
    removeItem(key: string): void {
      if (controls.failRemove) throw new Error("removeItem failed");
      data.delete(key);
    },
    clear(): void {
      data.clear();
    },
  };
  return { store, data, controls };
}

const globalScope = globalThis as unknown as { window?: unknown };
let windowSaved = false;
let hadWindow = false;
let priorWindow: unknown;

function installWindowObject(windowObject: unknown): void {
  if (!windowSaved) {
    windowSaved = true;
    hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
    priorWindow = globalScope.window;
  }
  if (windowObject === undefined) delete globalScope.window;
  else globalScope.window = windowObject;
}

function restoreWindow(): void {
  if (!windowSaved) return;
  windowSaved = false;
  if (hadWindow) globalScope.window = priorWindow;
  else delete globalScope.window;
}

function installStorage(store: unknown): void {
  installWindowObject({
    sessionStorage: store,
    get localStorage() {
      throw new Error("localStorage must not be used");
    },
  });
}

let moduleCounter = 0;

async function loadSupport(): Promise<SupportModule> {
  moduleCounter += 1;
  const url = new URL("../src/lib/supportTicket.ts", import.meta.url);
  url.searchParams.set("instance", String(moduleCounter));
  return (await import(url.href)) as SupportModule;
}

test("pending host-stop marker round-trips and survives same-tab reload", async (t) => {
  const { store, data } = createStorage();
  installStorage(store);
  t.after(restoreWindow);

  const first = await loadSupport();
  const key = first.ensureKey();
  first.rememberHostStop(key, "ticket-1");
  assert.equal(first.readHostStopId(key), "ticket-1");
  assert.equal(first.readHostStopId(null), null);
  assert.equal(first.readHostStopId(""), null);

  const raw = data.get(AUX_STORAGE) ?? "";
  assert.notEqual(raw, "");
  assert.equal(raw.includes(key), false, "raw key must not be copied to auxiliary storage");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsed).sort(), ["k", "t"]);
  assert.equal(parsed.t, "ticket-1");
  assert.equal(data.size, 2);

  const reloaded = await loadSupport();
  assert.equal(reloaded.readKey(), key);
  assert.equal(reloaded.ensureKey(), key);
  assert.equal(reloaded.readHostStopId(key), "ticket-1");
  assert.equal(data.size, 2);
});

test("changed key hides marker and blocks stale writers", async (t) => {
  const { store, data } = createStorage();
  installStorage(store);
  t.after(restoreWindow);

  const support = await loadSupport();
  const keyA = support.ensureKey();
  support.rememberHostStop(keyA, "ticket-a");
  assert.equal(support.readHostStopId(keyA), "ticket-a");

  data.set(KEY_STORAGE, "replacement-key");
  assert.equal(support.readKey(), "replacement-key");
  assert.equal(support.readHostStopId("replacement-key"), null);
  assert.equal(support.readHostStopId(keyA), null);

  support.rememberHostStop(keyA, "stale-ticket");
  assert.equal(data.get(KEY_STORAGE), "replacement-key");
  assert.equal(support.readHostStopId("replacement-key"), null);

  support.rememberHostStop("replacement-key", "ticket-new");
  assert.equal(support.readHostStopId("replacement-key"), "ticket-new");
  support.forgetHostStop(keyA, "ticket-a");
  assert.equal(support.readHostStopId("replacement-key"), "ticket-new");
});

test("forgetHostStop requires exact key and ticket bindings", async (t) => {
  const { store, data } = createStorage();
  installStorage(store);
  t.after(restoreWindow);

  const support = await loadSupport();
  const key = support.ensureKey();
  support.rememberHostStop(key, "ticket-new");

  support.forgetHostStop(key, "ticket-old");
  support.forgetHostStop("not-the-key", "ticket-new");
  support.forgetHostStop(key, "");
  support.forgetHostStop("", "ticket-new");
  assert.equal(support.readHostStopId(key), "ticket-new");

  support.rememberHostStop(key, "ticket-1");
  support.rememberHostStop(key, "ticket-2");
  assert.equal(support.readHostStopId(key), "ticket-2");
  support.forgetHostStop(key, "ticket-1");
  assert.equal(support.readHostStopId(key), "ticket-2");

  support.forgetHostStop(key, "ticket-2");
  assert.equal(support.readHostStopId(key), null);
  assert.equal(support.readKey(), key);
  assert.equal(data.get(KEY_STORAGE), key);
  assert.equal(data.has(AUX_STORAGE), false);
  support.forgetHostStop(key, "ticket-2");
});

test("fresh ensureKey generation and genuine clearKey remove metadata", async (t) => {
  const { store, data } = createStorage();
  installStorage(store);
  t.after(restoreWindow);

  const support = await loadSupport();
  const keyA = support.ensureKey();
  support.rememberHostStop(keyA, "ticket-a");
  assert.equal(data.has(AUX_STORAGE), true);

  data.delete(KEY_STORAGE);
  assert.equal(support.readKey(), null);
  const keyB = support.ensureKey();
  assert.notEqual(keyB, keyA);
  assert.equal(support.readHostStopId(keyA), null);
  assert.equal(support.readHostStopId(keyB), null);
  assert.equal(data.has(AUX_STORAGE), false);
  assert.equal(data.get(KEY_STORAGE), keyB);

  support.rememberHostStop(keyB, "ticket-b");
  assert.equal(data.has(AUX_STORAGE), true);
  support.clearKey();
  assert.equal(support.readKey(), null);
  assert.equal(data.has(KEY_STORAGE), false);
  assert.equal(data.has(AUX_STORAGE), false);
  assert.equal(support.readHostStopId(keyB), null);
});

test("failed setItem keeps the pending marker in memory fallback", async (t) => {
  const { store, data, controls } = createStorage();
  installStorage(store);
  t.after(restoreWindow);

  const support = await loadSupport();
  const key = support.ensureKey();
  controls.failSet = true;
  support.rememberHostStop(key, "ticket-memory");
  assert.equal(support.readHostStopId(key), "ticket-memory");
  assert.equal(data.has(AUX_STORAGE), false);

  support.forgetHostStop(key, "ticket-other");
  assert.equal(support.readHostStopId(key), "ticket-memory");
  support.forgetHostStop(key, "ticket-memory");
  assert.equal(support.readHostStopId(key), null);

  support.rememberHostStop(key, "ticket-2");
  assert.equal(support.readHostStopId(key), "ticket-2");

  const offline = createStorage({ failSet: true });
  installStorage(offline.store);
  const memoryOnly = await loadSupport();
  const offlineKey = memoryOnly.ensureKey();
  memoryOnly.rememberHostStop(offlineKey, "ticket-offline");
  assert.equal(memoryOnly.readHostStopId(offlineKey), "ticket-offline");
  memoryOnly.forgetHostStop(offlineKey, "ticket-offline");
  assert.equal(memoryOnly.readHostStopId(offlineKey), null);
});

test("marker works in memory when sessionStorage is unavailable", async (t) => {
  t.after(restoreWindow);

  installWindowObject(undefined);
  const noWindow = await loadSupport();
  const keyA = noWindow.ensureKey();
  noWindow.rememberHostStop(keyA, "ticket-no-window");
  assert.equal(noWindow.readHostStopId(keyA), "ticket-no-window");
  noWindow.forgetHostStop(keyA, "ticket-other");
  assert.equal(noWindow.readHostStopId(keyA), "ticket-no-window");
  noWindow.clearKey();
  assert.equal(noWindow.readHostStopId(keyA), null);

  installWindowObject({
    get sessionStorage(): Storage {
      throw new Error("sessionStorage blocked");
    },
  });
  const blocked = await loadSupport();
  const keyB = blocked.ensureKey();
  blocked.rememberHostStop(keyB, "ticket-blocked");
  assert.equal(blocked.readHostStopId(keyB), "ticket-blocked");
  blocked.forgetHostStop(keyB, "ticket-blocked");
  assert.equal(blocked.readHostStopId(keyB), null);
});

test("read and remove failures use guarded memory fallback", async (t) => {
  const unreadable = createStorage({ failGet: true });
  installStorage(unreadable.store);
  t.after(restoreWindow);

  const readFallback = await loadSupport();
  const keyA = readFallback.ensureKey();
  readFallback.rememberHostStop(keyA, "ticket-read");
  assert.equal(readFallback.readHostStopId(keyA), "ticket-read");
  readFallback.forgetHostStop(keyA, "ticket-other");
  assert.equal(readFallback.readHostStopId(keyA), "ticket-read");
  readFallback.forgetHostStop(keyA, "ticket-read");
  assert.equal(readFallback.readHostStopId(keyA), null);

  const unremovable = createStorage();
  installStorage(unremovable.store);
  const removeFallback = await loadSupport();
  const keyB = removeFallback.ensureKey();
  removeFallback.rememberHostStop(keyB, "ticket-remove");
  unremovable.controls.failRemove = true;
  removeFallback.forgetHostStop(keyB, "ticket-remove");
  assert.equal(removeFallback.readHostStopId(keyB), null);
  assert.equal(unremovable.data.has(AUX_STORAGE), true);

  // A failed key removal leaves the underlying key, so metadata stays bound.
  const guarded = createStorage();
  installStorage(guarded.store);
  const clearGuarded = await loadSupport();
  const keyC = clearGuarded.ensureKey();
  clearGuarded.rememberHostStop(keyC, "ticket-keep");
  guarded.controls.failRemove = true;
  clearGuarded.clearKey();
  assert.equal(clearGuarded.readKey(), keyC);
  assert.equal(clearGuarded.readHostStopId(keyC), "ticket-keep");
  guarded.controls.failRemove = false;
  clearGuarded.clearKey();
  assert.equal(clearGuarded.readKey(), null);
  assert.equal(clearGuarded.readHostStopId(keyC), null);
});
