import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

const channelName = "rete.management.team-book.v1";

function replaceGlobal(t: TestContext, key: "window" | "BroadcastChannel", value: unknown) {
  const original = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, key, original);
    else Reflect.deleteProperty(globalThis, key);
  });
}

async function setup(t: TestContext, { browser = true, supported = true } = {}) {
  const channels: FakeChannel[] = [];
  const faults = { construct: false, send: false, close: false };
  let constructions = 0;

  class FakeChannel extends EventTarget {
    readonly name: string;
    onmessage: ((event: MessageEvent) => void) | null = null;
    readonly sent: unknown[] = [];
    closeCalls = 0;

    constructor(name: string) {
      super();
      this.name = name;
      constructions += 1;
      if (faults.construct) throw new Error("channel construction failed");
      channels.push(this);
    }

    postMessage(data: unknown) {
      this.sent.push(data);
      if (faults.send) throw new Error("channel send failed");
    }

    receive(data: unknown) {
      const event = new MessageEvent("message", { data });
      this.onmessage?.(event);
      this.dispatchEvent(event);
    }

    close() {
      this.closeCalls += 1;
      if (faults.close) throw new Error("channel close failed");
    }
  }

  const channelConstructor = supported ? FakeChannel : undefined;
  replaceGlobal(t, "window", browser ? { BroadcastChannel: channelConstructor } : undefined);
  replaceGlobal(t, "BroadcastChannel", channelConstructor);

  const url = new URL("../../src/components/management/teamBookInvalidation.ts", import.meta.url);
  url.searchParams.set("case", t.name);
  const api: typeof import("../../src/components/management/teamBookInvalidation.ts") =
    await import(url.href);

  return { ...api, channels, faults, constructions: () => constructions };
}

test("SSR keeps synchronous local invalidation without opening a global channel", async (t) => {
  const bus = await setup(t, { browser: false });
  const listener = t.mock.fn();
  const unsubscribe = bus.subscribeTeamBookInvalidation({}, listener);

  bus.invalidateTeamBooks();
  assert.equal(listener.mock.callCount(), 1);
  unsubscribe();
  bus.invalidateTeamBooks();
  assert.equal(listener.mock.callCount(), 1);
  assert.equal(bus.constructions(), 0);
});

test("source excludes every subscription of the same owner and shares one channel", async (t) => {
  const bus = await setup(t);
  const source = {};
  const sourceFirst = t.mock.fn();
  const sourceSecond = t.mock.fn();
  const other = t.mock.fn();
  const stopFirst = bus.subscribeTeamBookInvalidation(source, sourceFirst);
  const stopSecond = bus.subscribeTeamBookInvalidation(source, sourceSecond);
  const stopOther = bus.subscribeTeamBookInvalidation({}, other);

  assert.equal(bus.channels.length, 1);
  const [channel] = bus.channels;
  assert.equal(channel.name, channelName);
  bus.invalidateTeamBooks(source);
  assert.equal(sourceFirst.mock.callCount(), 0);
  assert.equal(sourceSecond.mock.callCount(), 0);
  assert.equal(other.mock.callCount(), 1);

  stopFirst();
  stopOther();
  assert.equal(channel.closeCalls, 0);
  bus.invalidateTeamBooks();
  assert.equal(sourceFirst.mock.callCount(), 0);
  assert.equal(sourceSecond.mock.callCount(), 1);
  assert.equal(other.mock.callCount(), 1);
  assert.deepEqual(channel.sent, ["invalidate", "invalidate"]);

  stopSecond();
  assert.equal(channel.closeCalls, 1);
});

test("publishes and closes a temporary channel without local subscribers", async (t) => {
  const bus = await setup(t);
  bus.invalidateTeamBooks({ syntheticId: "must stay local" });

  assert.equal(bus.channels.length, 1);
  const [channel] = bus.channels;
  assert.equal(channel.name, channelName);
  assert.deepEqual(channel.sent, ["invalidate"]);
  assert.equal(channel.closeCalls, 1);
});

test("only the exact external message invalidates all owners without rebroadcast", async (t) => {
  const bus = await setup(t);
  const first = t.mock.fn();
  const second = t.mock.fn();
  const stopFirst = bus.subscribeTeamBookInvalidation({}, first);
  const stopSecond = bus.subscribeTeamBookInvalidation({}, second);
  const [channel] = bus.channels;

  for (const message of [null, 1, "INVALIDATE", "invalidate ", { type: "invalidate" }, ["invalidate"]]) {
    channel.receive(message);
  }
  assert.equal(first.mock.callCount(), 0);
  assert.equal(second.mock.callCount(), 0);

  channel.receive("invalidate");
  assert.equal(first.mock.callCount(), 1);
  assert.equal(second.mock.callCount(), 1);
  assert.equal(bus.channels.length, 1);
  assert.deepEqual(channel.sent, []);

  stopFirst();
  stopSecond();
});

test("unsupported browsers still notify local subscribers", async (t) => {
  const bus = await setup(t, { supported: false });
  const listener = t.mock.fn();
  const unsubscribe = bus.subscribeTeamBookInvalidation({}, listener);

  bus.invalidateTeamBooks();
  assert.equal(listener.mock.callCount(), 1);
  unsubscribe();
});

test("constructor failures are isolated from subscriptions and standalone publishing", async (t) => {
  const bus = await setup(t);
  bus.faults.construct = true;
  const listener = t.mock.fn();
  const unsubscribe = bus.subscribeTeamBookInvalidation({}, listener);

  bus.invalidateTeamBooks();
  assert.equal(listener.mock.callCount(), 1);
  unsubscribe();
  bus.invalidateTeamBooks();
  assert.ok(bus.constructions() > 0);
  assert.deepEqual(bus.channels, []);
});

test("send, close, and subscriber exceptions do not break delivery or channel reuse", async (t) => {
  const bus = await setup(t);
  bus.faults.send = true;
  bus.faults.close = true;
  const broken = t.mock.fn(() => { throw new Error("subscriber failed"); });
  const listener = t.mock.fn();
  const stopBroken = bus.subscribeTeamBookInvalidation({}, broken);
  const stopListener = bus.subscribeTeamBookInvalidation({}, listener);
  const [channel] = bus.channels;

  bus.invalidateTeamBooks();
  assert.equal(broken.mock.callCount(), 1);
  assert.equal(listener.mock.callCount(), 1);
  assert.deepEqual(channel.sent, ["invalidate"]);

  channel.receive("invalidate");
  assert.equal(broken.mock.callCount(), 2);
  assert.equal(listener.mock.callCount(), 2);
  assert.deepEqual(channel.sent, ["invalidate"]);

  stopBroken();
  stopListener();
  assert.equal(channel.closeCalls, 1);

  bus.invalidateTeamBooks();
  assert.equal(bus.channels.length, 2);
  const temporary = bus.channels[1];
  assert.deepEqual(temporary.sent, ["invalidate"]);
  assert.equal(temporary.closeCalls, 1);
});
