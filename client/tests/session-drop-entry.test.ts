import assert from "node:assert/strict";
import test from "node:test";
import type { SessionFileDropBinding } from "../src/lib/session-file-drop.ts";
import {
  createSessionFileDropBinding, type SessionClipboardFilesNegotiation,
  type SessionFileDropBindingOptions, type SessionFileUploadAuthorization,
} from "../src/lib/session-file-drop-provider.ts";
import { attachSessionFileDrop } from "../src/lib/session-drop-entry.ts";
import type { SessionServicesProvider } from "../src/lib/session-services.ts";
import type { RemoteSession } from "../src/lib/session.ts";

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
  const options: SessionFileDropBindingOptions = {
    session: session as unknown as RemoteSession,
    channel,
    uploadAuthorization: auth.source,
    clipboardFilesNegotiation: negotiation.source,
  };
  createSessionFileDropBinding(options);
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
  return { session, channel, auth, negotiation, options, state, lifetime, storeEvents, allow, negotiate, init };
}

type Attach = typeof attachSessionFileDrop;
type Register = Parameters<Attach>[1];
type Services = NonNullable<Parameters<Attach>[2]>;
type Registration = { fileDrop: SessionFileDropBinding; services?: Services };

function attach(f: ReturnType<typeof fixture>, services?: Services) {
  const calls: { session: unknown; entry: Registration }[] = [];
  let unregistered = 0;
  const register = ((session: unknown, entry: Registration) => {
    calls.push({ session, entry });
    return () => { unregistered += 1; };
  }) as unknown as Register;
  const off = services === undefined
    ? attachSessionFileDrop(f.options, register)
    : attachSessionFileDrop(f.options, register, services);
  return { calls, off, unregistered: () => unregistered };
}

test("registers a bound fileDrop entry, forwards services, and unregisters on cleanup", () => {
  const f = fixture();
  const first = attach(f);
  assert.equal(first.calls.length, 1);
  assert.equal(first.calls[0]!.session, f.session);
  const entry = first.calls[0]!.entry;
  assert.equal(typeof entry.fileDrop.getSnapshot, "function");
  assert.equal(typeof entry.fileDrop.subscribe, "function");
  assert.equal(entry.services, undefined);
  assert.equal(entry.fileDrop.getSnapshot(), undefined);
  assert.equal(first.unregistered(), 0);
  first.off();
  assert.equal(first.unregistered(), 1);
  assert.equal(first.calls.length, 1);

  const services: SessionServicesProvider = { getSnapshot: () => null, subscribe: () => () => {} };
  const second = attach(f, services);
  assert.equal(second.calls.length, 1);
  assert.equal(second.calls[0]!.entry.services, services);
  assert.equal(second.calls[0]!.entry.fileDrop.getSnapshot(), undefined);
  second.off();
  assert.equal(second.unregistered(), 1);
  assert.equal(f.auth.events.count() + f.negotiation.events.count() + f.lifetime.count() + f.storeEvents.count(), 0);
});

test("publishes no grant before approval and exposes the matching channel grant", () => {
  const f = fixture();
  const { calls } = attach(f);
  const fileDrop = calls[0]!.entry.fileDrop;
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow();
  assert.equal(fileDrop.getSnapshot(), undefined); // negotiation still missing
  f.negotiate();
  const grant = fileDrop.getSnapshot();
  assert.ok(grant);
  assert.equal(grant.session, f.session);
  assert.equal(grant.epoch, f.session.qualityConnection);
  assert.equal(grant.transportEpoch, f.session.transportEpoch);
  assert.equal(grant.access.enabled, true);
  assert.equal(grant.access.platform, "web");
  assert.equal(grant.access.direction, "upload");
  assert.equal(grant.access.route, "direct");
  assert.equal(grant.access.filePolicy, "allow");
  assert.deepEqual(grant.access.directions, { upload: true, download: false });
  assert.deepEqual(grant.access.negotiated, { independent: true, clipboard: true });
});

test("rejects mismatched channel and epoch grants until fresh approval", () => {
  const f = fixture();
  const { calls } = attach(f);
  const fileDrop = calls[0]!.entry.fileDrop;
  f.init();
  assert.ok(fileDrop.getSnapshot());

  f.allow({ channel: {} });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow({ sid: 8 });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow({ qualityConnection: 2 });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow({ transportEpoch: 1 });
  assert.equal(fileDrop.getSnapshot(), undefined); // wrong epoch
  f.allow({ session: { ...f.session } as unknown as RemoteSession });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow();
  assert.ok(fileDrop.getSnapshot());

  f.negotiate({ channel: {} });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.negotiate({ sid: 8 });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.negotiate({ transportEpoch: 1 });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.negotiate({ platform: "desktop" });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.negotiate();
  assert.ok(fileDrop.getSnapshot());

  f.session.transportEpoch = 3;
  f.session.emit();
  assert.equal(fileDrop.getSnapshot(), undefined); // stale grant epoch
  f.allow();
  assert.equal(fileDrop.getSnapshot(), undefined); // stale negotiation epoch
  f.negotiate();
  assert.equal(fileDrop.getSnapshot()?.transportEpoch, 3);

  f.session.qualityConnection = 4;
  f.session.emit();
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow();
  f.negotiate();
  assert.equal(fileDrop.getSnapshot()?.epoch, 4);
});

test("revocation withdraws the grant, notifies subscribers, and detaches listeners", () => {
  const f = fixture();
  const { calls, off } = attach(f);
  const fileDrop = calls[0]!.entry.fileDrop;
  const seen: boolean[] = [];
  const unsubscribe = fileDrop.subscribe(() => {
    seen.push(fileDrop.getSnapshot() !== undefined);
  });
  f.init();
  assert.equal(seen.at(-1), true);
  assert.ok(fileDrop.getSnapshot());

  f.auth.set(undefined);
  assert.equal(fileDrop.getSnapshot(), undefined);
  assert.equal(seen.at(-1), false);
  f.allow();
  assert.ok(fileDrop.getSnapshot());
  assert.equal(seen.at(-1), true);

  f.allow({ authorized: false });
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.allow();
  assert.ok(fileDrop.getSnapshot());
  f.negotiation.set(undefined);
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.negotiate();
  assert.ok(fileDrop.getSnapshot());

  f.session.viewOnly = true;
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.session.viewOnly = false;
  f.session.closedReason = { kind: "closed" };
  assert.equal(fileDrop.getSnapshot(), undefined);
  f.session.closedReason = null;
  assert.ok(fileDrop.getSnapshot());

  unsubscribe();
  assert.equal(f.auth.events.count(), 0);
  assert.equal(f.negotiation.events.count(), 0);
  assert.equal(f.storeEvents.count(), 0);
  assert.equal(f.lifetime.count(), 1);
  off();
  assert.equal(f.auth.events.count() + f.negotiation.events.count() + f.lifetime.count() + f.storeEvents.count(), 0);
});
