import assert from "node:assert/strict";
import test from "node:test";
import { BrowserFileDropQueue } from "../src/lib/browser-file-drop.ts";
import { hasSessionFileDropScope, sessionFileDropSource } from "../src/lib/session-file-drop.ts";
import {
  createSessionFileDropBinding, type SessionClipboardFilesNegotiation,
  type SessionFileUploadAuthorization,
} from "../src/lib/session-file-drop-provider.ts";
import type { RemoteSession } from "../src/lib/session.ts";
import { offerCompletedDrop } from "../src/lib/transfer-session-offer.ts";

function notification() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit() { for (const listener of [...listeners]) listener(); },
    count: () => listeners.size,
  };
}

function sourceOf<T>(initial: T | undefined) {
  const events = notification();
  let value = initial;
  return {
    events,
    source: { getSnapshot: () => value, subscribe: events.subscribe },
    set(next: T | undefined) { value = next; events.emit(); },
  };
}

function fixture() {
  const lifetime = notification();
  const session = {
    id: "session-1", state: "live" as "live" | "closed", closedReason: null as unknown,
    sid: 7 as number | null, qualityConnection: 3 as number | null, transportEpoch: 2 as number | undefined,
    viewOnly: false, viewOnlyPending: false, viewOnlyLocked: false as boolean | null,
    clipboardSync: true, subscribe: lifetime.subscribe, emit: lifetime.emit,
  };
  const channel = {};
  const auth = sourceOf<SessionFileUploadAuthorization>();
  const negotiation = sourceOf<SessionClipboardFilesNegotiation>();
  const state = { sessions: [session], parkedTabs: [], view: session.id, consoleHidden: false };
  const storeEvents = notification();
  const store = { get: () => state, subscribe: storeEvents.subscribe } as unknown as
    Parameters<typeof sessionFileDropSource>[2];
  const doc = Object.assign(new EventTarget(), { hidden: false });
  const binding = createSessionFileDropBinding({
    session: session as unknown as RemoteSession,
    channel,
    uploadAuthorization: auth.source,
    clipboardFilesNegotiation: negotiation.source,
  });
  const source = sessionFileDropSource(session as unknown as RemoteSession, binding, store, doc);
  const allow = (patch: Partial<SessionFileUploadAuthorization> = {}) => {
    auth.set({
      session: session as unknown as RemoteSession, channel, sid: session.sid,
      qualityConnection: session.qualityConnection, transportEpoch: session.transportEpoch,
      authorized: true, route: "direct", filePolicy: "allow",
      directions: { upload: true, download: false }, ...patch,
    } as SessionFileUploadAuthorization);
  };
  const negotiate = (patch: Partial<SessionClipboardFilesNegotiation> = {}) => {
    negotiation.set({
      session: session as unknown as RemoteSession, channel, sid: session.sid,
      qualityConnection: session.qualityConnection, transportEpoch: session.transportEpoch,
      platform: "web", negotiated: { independent: true, clipboard: true }, ...patch,
    } as SessionClipboardFilesNegotiation);
  };
  const init = () => { allow(); negotiate(); };
  return { session, channel, auth, negotiation, binding, source, state, lifetime, storeEvents, doc, allow, negotiate, init };
}

test("publishes only the explicit web upload authorization and negotiated clipboard state", () => {
  const f = fixture();
  f.allow({ route: "relay", filePolicy: "allow", directions: { upload: true, download: true } });
  f.negotiate({ negotiated: { independent: true, clipboard: true } });
  const first = f.source.snapshot();
  assert.equal(hasSessionFileDropScope(first), true);
  assert.deepEqual(first, {
    enabled: true, platform: "web", sessionEpoch: "1", direction: "upload", route: "relay",
    filePolicy: "allow", directions: { upload: true, download: true },
    negotiated: { independent: true, clipboard: true },
  });
  const epochs: (string | null)[] = [];
  const off = f.source.subscribe(() => { epochs.push(f.source.snapshot().sessionEpoch); });
  f.allow({ route: "direct" });
  f.negotiate({ negotiated: { independent: true, clipboard: false } });
  f.allow({ filePolicy: "downloadOnly" });
  assert.deepEqual(epochs, ["2", "3", "4"]);
  assert.equal(f.source.snapshot().negotiated.clipboard, false);
  assert.equal(f.source.snapshot().filePolicy, "downloadOnly");
  off();
});

test("missing, malformed or mismatched grants and negotiation withdraw access", () => {
  const f = fixture();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false); // neither source has state
  f.allow();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false); // negotiation still missing
  f.negotiate();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), true);

  f.allow({ authorized: false });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.allow({ channel: {} });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.allow({ sid: 8 });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.allow({ qualityConnection: 2 });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.allow({ transportEpoch: 1 });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.allow({ session: { ...f.session } as unknown as RemoteSession });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.allow();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), true);

  f.negotiation.set(undefined);
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.negotiate({ channel: {} });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.negotiate({ platform: "desktop" });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.negotiate({ sid: 8 });
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.negotiate();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), true);

  f.session.viewOnly = true;
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.session.viewOnly = false;
  f.session.viewOnlyLocked = true;
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.session.viewOnlyLocked = false;
  f.session.closedReason = { kind: "closed" };
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  f.session.closedReason = null;
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), true);

  const broken = {
    getSnapshot(): SessionFileUploadAuthorization { throw new Error("unavailable"); },
    subscribe: f.auth.events.subscribe,
  };
  const brokenBinding = createSessionFileDropBinding({
    session: f.session as unknown as RemoteSession, channel: f.channel,
    uploadAuthorization: broken, clipboardFilesNegotiation: f.negotiation.source,
  });
  assert.equal(brokenBinding.getSnapshot(), undefined);
});

test("revocation and reapproval clear the real drop queue and offer path", async () => {
  const f = fixture();
  f.init();
  const queue = new BrowserFileDropQueue(f.source);
  const disconnect = queue.connect();
  const transfer = (name: string, bytes: number[]) => {
    const file = new File([Uint8Array.from(bytes)], name);
    return {
      files: { length: 1, item: (index: number) => (index === 0 ? file : null) },
      items: [{ kind: "file", webkitGetAsEntry: () => null }],
      types: ["Files"],
    } as unknown as DataTransfer;
  };
  const staged = transfer("private.bin", [1, 2, 3]);
  queue.offer(staged, false);
  assert.deepEqual(queue.snapshot().rows.map(({ state }) => state), ["ready"]);
  await queue.approve("start");
  assert.equal(queue.snapshot().rows[0]?.state, "complete");
  assert.deepEqual([...(queue.completed(0) ?? [])], [1, 2, 3]);

  f.auth.set(undefined);
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  assert.deepEqual(queue.snapshot().rows, []);
  assert.equal(queue.completed(0), undefined);
  f.allow();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), true);

  queue.offer(transfer("second.bin", [4, 5]), false);
  await queue.approve("start");
  const created: File[] = [];
  const offers: unknown[] = [];
  const offerSession = { offerFiles: async (files: unknown) => { offers.push(files); return true; } };
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const offering = offerCompletedDrop(queue, offerSession, {
    loadFiles: async () => {
      await pending;
      return { LocalFiles: { fromDataTransfer: (dt: DataTransfer) => ({ dt }) } };
    },
    createTransfer: () => ({ items: { add: (file: File) => { created.push(file); } } }) as unknown as DataTransfer,
    stillAllowed: () => hasSessionFileDropScope(f.source.snapshot()) &&
      f.source.snapshot().negotiated.clipboard === true,
  });
  f.negotiate({ negotiated: { independent: true, clipboard: false } });
  release();
  assert.equal(await offering, "stale");
  assert.equal(offers.length, 0);

  f.negotiate();
  queue.offer(transfer("third.bin", [6]), false);
  await queue.approve("start");
  const sent = await offerCompletedDrop(queue, offerSession, {
    loadFiles: async () => ({ LocalFiles: { fromDataTransfer: (dt: DataTransfer) => ({ dt }) } }),
    createTransfer: () => ({ items: { add: (file: File) => { created.push(file); } } }) as unknown as DataTransfer,
    stillAllowed: () => hasSessionFileDropScope(f.source.snapshot()),
  });
  assert.equal(sent, "sent");
  assert.equal(offers.length, 1);
  assert.deepEqual(created.map(({ name }) => name), ["file-1"]);
  assert.deepEqual(Array.from(new Uint8Array(await created[0].arrayBuffer())), [6]);
  disconnect();
});

test("a read by an earlier source subscriber cannot swallow revocation notifications", () => {
  const f = fixture();
  f.init();
  const reads: boolean[] = [];
  const offEarlier = f.auth.source.subscribe(() => {
    reads.push(f.binding.getSnapshot() !== undefined);
  });
  const seen: boolean[] = [];
  const off = f.binding.subscribe(() => {
    seen.push(f.binding.getSnapshot() !== undefined);
  });
  f.auth.set(undefined);
  assert.deepEqual(reads, [false]);
  assert.deepEqual(seen, [false]);
  f.allow();
  assert.deepEqual(reads, [false, true]);
  assert.deepEqual(seen, [false, true]);
  f.session.emit();
  assert.deepEqual(seen, [false, true]);
  off();
  offEarlier();
});

test("reconnection requires a fresh channel-bound grant and listeners detach", () => {
  const f = fixture();
  f.init();
  const seen: (string | null)[] = [];
  const off = f.source.subscribe(() => { seen.push(f.source.snapshot().sessionEpoch); });
  const before = f.source.snapshot();
  assert.equal(hasSessionFileDropScope(before), true);

  f.session.emit(); // unrelated session notification keeps the same grant
  assert.equal(f.source.snapshot(), before);
  assert.deepEqual(seen, ["1"]);

  f.session.state = "closed";
  f.session.emit();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
  assert.equal(seen.at(-1), null);
  f.session.state = "live";
  f.session.qualityConnection = 4;
  f.session.transportEpoch = 3;
  f.session.sid = 8;
  f.session.emit();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false); // old authorization/negotiation
  f.allow();
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false); // old negotiation
  f.negotiate();
  const renewed = f.source.snapshot();
  assert.equal(hasSessionFileDropScope(renewed), true);
  assert.notEqual(renewed.sessionEpoch, before.sessionEpoch);
  assert.equal(seen.at(-1), renewed.sessionEpoch);

  off();
  assert.equal(f.auth.events.count() + f.negotiation.events.count() + f.lifetime.count() + f.storeEvents.count(), 0);
  f.auth.set(undefined);
  assert.equal(hasSessionFileDropScope(f.source.snapshot()), false);
});
