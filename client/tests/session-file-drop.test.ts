import assert from "node:assert/strict";
import test from "node:test";
import type { DropAccess } from "../src/lib/drop-access.ts";
import {
  hasSessionFileDropScope, sessionFileDropSource, type SessionFileDropGrant,
} from "../src/lib/session-file-drop.ts";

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

const allowed: DropAccess = {
  enabled: true, platform: "web", sessionEpoch: "approval", direction: "upload", route: "direct",
  filePolicy: "allow", directions: { upload: true, download: false },
  negotiated: { independent: true, clipboard: false },
};

function fixture() {
  const lifetime = notification();
  const storeEvents = notification();
  const grants = notification();
  const session = {
    id: "same", state: "live" as "live" | "closed", qualityConnection: 7, transportEpoch: 1,
    viewOnly: false, viewOnlyPending: false, viewOnlyLocked: false, closedReason: null,
    subscribe: lifetime.subscribe,
  };
  const state = { sessions: [session], parkedTabs: [] as (typeof session)[], view: session.id, consoleHidden: false };
  const doc = Object.assign(new EventTarget(), { hidden: false });
  let grant: SessionFileDropGrant | undefined = { session, epoch: 7, transportEpoch: 1, access: allowed };
  const binding = { subscribe: grants.subscribe, getSnapshot: () => grant };
  // This unit supplies the store read projection. The browser fixture drives the actual store.
  const store = { get: () => state, subscribe: storeEvents.subscribe } as unknown as Parameters<typeof sessionFileDropSource>[2];
  return {
    source: sessionFileDropSource(session, binding, store, doc),
    session, state, doc, lifetime, storeEvents, grants,
    publish(next: SessionFileDropGrant | undefined) { grant = next; grants.emit(); },
  };
}

test("scope uses exact active session object, epoch, platform and control permission", () => {
  const { source, state, session, publish } = fixture();
  const visible = () => hasSessionFileDropScope(source.snapshot());
  assert.equal(visible(), true);
  const replacement = { ...session };
  state.sessions = [replacement];
  assert.equal(visible(), false);
  state.sessions = [session];
  state.view = "home";
  assert.equal(visible(), false);
  state.view = session.id;
  state.parkedTabs = [session];
  assert.equal(visible(), false);
  state.parkedTabs = [];
  publish({ session: replacement, epoch: 7, transportEpoch: 1, access: allowed });
  assert.equal(visible(), false);
  publish({ session, epoch: 6, transportEpoch: 1, access: allowed });
  assert.equal(visible(), false);
  publish({ session, epoch: 7, transportEpoch: 1, access: { ...allowed, platform: "desktop" } });
  assert.equal(visible(), false);
  publish({ session, epoch: 7, transportEpoch: 1, access: allowed });
  session.transportEpoch = 2;
  assert.equal(visible(), false);
  session.transportEpoch = 1;
  session.viewOnlyPending = true;
  assert.equal(visible(), false);
  session.viewOnlyPending = false;
  assert.equal(visible(), true);
  session.viewOnly = true;
  assert.equal(visible(), false);
});

test("transient visibility, access and session changes invalidate the prior approval synchronously", () => {
  const { source, session, state, doc, lifetime, storeEvents, grants, publish } = fixture();
  const epochs: (string | null)[] = [];
  const before = source.snapshot();
  const off = source.subscribe(() => { epochs.push(source.snapshot().sessionEpoch); });
  assert.equal(source.snapshot(), before);
  state.consoleHidden = true;
  storeEvents.emit();
  state.consoleHidden = false;
  storeEvents.emit();
  doc.hidden = true;
  doc.dispatchEvent(new Event("visibilitychange"));
  doc.hidden = false;
  doc.dispatchEvent(new Event("visibilitychange"));
  publish({ session, epoch: 7, transportEpoch: 1, access: { ...allowed, route: "relay" } });
  publish({ session, epoch: 7, transportEpoch: 1, access: allowed });
  session.qualityConnection = 8;
  lifetime.emit();
  publish({ session, epoch: 8, transportEpoch: 1, access: allowed });
  assert.deepEqual(epochs, [null, "2", null, "3", "4", "5", null, "6"]);

  off();
  assert.equal(grants.count() + storeEvents.count() + lifetime.count(), 0);
  doc.dispatchEvent(new Event("visibilitychange"));
  assert.equal(epochs.length, 8);
});
