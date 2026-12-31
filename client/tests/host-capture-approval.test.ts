import assert from "node:assert/strict";
import test from "node:test";
import { syntheticCaptureGrant } from "../src/lib/capture-access.ts";
import { selectLiveSurface } from "../src/lib/live-surface.ts";
import { createMinimapApproval } from "../src/lib/minimap-approval.ts";
import { createHostCaptureServices } from "../src/lib/session-capture-approval.ts";
import { selectSessionServices } from "../src/lib/session-services.ts";

function signal() {
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit() { for (const listener of [...listeners]) listener(); },
  };
}

function fixture() {
  const displayA = { index: 0, name: "DISPLAY-A", x: 0, y: 0, width: 1920, height: 1080, primary: true };
  const displayB = { index: 0, name: "DISPLAY-B", x: 0, y: 0, width: 2560, height: 1440, primary: true };
  let canvas = { width: 160, height: 90 } as unknown as HTMLCanvasElement;
  const screen = { contains: (node: unknown) => node === canvas } as unknown as HTMLDivElement;
  const events = signal();
  let approval: unknown = null;
  let surfaceEpoch: object = {};
  let displays: unknown[] = [displayA];
  let qualityConnection = 1;
  let transportEpoch = 7;
  const session = {
    id: "s1",
    kind: "desktop",
    state: "live",
    mode: "desktop",
    viewOnly: false,
    viewOnlyPending: false,
    viewOnlyLocked: false,
    privacyWanted: false,
    screen,
    displays,
    currentDisplay: 0,
    shown: [0],
    surfaceEpoch,
    qualityConnection,
    transportEpoch,
    subscribe: events.subscribe,
    get captureApproval() { return approval; },
    get captureCanvas() { return canvas; },
  };
  let channelOpen = true;
  const services = createHostCaptureServices({ session: session as never, channelCurrent: () => channelOpen });

  function approve(patch: { display?: number; surface?: number; grant?: number } = {}) {
    approval = Object.freeze({
      display: patch.display ?? 0,
      surface: patch.surface ?? 5,
      grant: patch.grant ?? 1,
      surfaceEpoch,
    });
    events.emit();
  }

  return {
    session,
    screen,
    services,
    events,
    approve,
    revoke() { approval = null; events.emit(); },
    setCanvas(next: HTMLCanvasElement) {
      // Mirrors RemoteSession.placeCanvases: replacing the primary canvas
      // rotates the surface epoch and clears the previous host approval.
      canvas = next;
      approval = null;
      surfaceEpoch = {};
      session.surfaceEpoch = surfaceEpoch;
      events.emit();
    },
    setDisplay(next: unknown) {
      displays = [next];
      session.displays = displays;
      session.currentDisplay = 0;
      session.shown = [0];
      surfaceEpoch = {};
      session.surfaceEpoch = surfaceEpoch;
      events.emit();
    },
    setPrivacy(on: boolean) { session.privacyWanted = on; events.emit(); },
    rotateEpoch() {
      surfaceEpoch = {};
      session.surfaceEpoch = surfaceEpoch;
      events.emit();
    },
    setViewOnly(on: boolean) { session.viewOnly = on; session.mode = on ? "viewOnly" : "desktop"; events.emit(); },
    reconnect() {
      qualityConnection += 1;
      transportEpoch += 1;
      surfaceEpoch = {};
      session.qualityConnection = qualityConnection;
      session.transportEpoch = transportEpoch;
      session.surfaceEpoch = surfaceEpoch;
      approval = null;
      events.emit();
    },
    end() { session.state = "closed"; events.emit(); },
    closeChannel(open: boolean) { channelOpen = open; events.emit(); },
    canvas: () => canvas,
    displayA,
    displayB,
  };
}

test("no host approval exposes no minimap or region capture", () => {
  const f = fixture();
  assert.equal(f.services.services.getSnapshot(), null);
  assert.equal(selectSessionServices(f.session as never, f.services.services.getSnapshot()), null);
  f.services.dispose();
});

test("host approval enables the exact approved surface, minimap frame, and region capture", () => {
  const f = fixture();
  f.services.services.subscribe(() => {});
  assert.equal(f.services.services.getSnapshot(), null);
  f.approve();
  const snapshot = f.services.services.getSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.session, f.session);
  assert.equal(snapshot.qualityConnection, 1);
  assert.equal(snapshot.transportEpoch, 7);
  assert.equal(selectSessionServices(f.session as never, snapshot), snapshot);
  const surface = snapshot.surface!;
  assert.equal(surface.screen, f.screen);
  assert.equal(surface.display, f.displayA);
  assert.equal(surface.displayIndex, 0);
  assert.equal(surface.surfaceEpoch, f.session.surfaceEpoch);

  const minimap = surface.minimap!.getSnapshot();
  assert.ok(minimap);
  assert.equal(minimap.session, f.session);
  assert.equal(minimap.canvas, f.canvas());
  assert.equal(minimap.epoch, 1);
  assert.equal(minimap.approval.sessionId, "s1");
  assert.equal(minimap.approval.surfaceId, "host:0:5");
  const capability = minimap.approval.capability;
  const grant = syntheticCaptureGrant(capability);
  assert.ok(grant);
  assert.equal(grant.canvas, f.canvas());
  assert.equal(grant.scope.sessionId, "s1");
  assert.equal(grant.scope.surfaceId, "host:0:5");
  assert.equal(grant.scope.grantId, "host:0:5:1");
  const state = grant.current();
  assert.ok(state);
  assert.equal(state.active, true);
  assert.equal(state.protection, "clear");
  assert.equal(state.captureConsent, "allow");

  const region = surface.region!.getSnapshot();
  assert.ok(region);
  assert.equal(region.enabled, true);
  assert.equal(region.session, f.session);
  assert.equal(region.canvas, f.canvas());
  assert.equal(region.epoch, 1);
  assert.equal(region.transportEpoch, 7);
  assert.equal(region.capability, capability);
  assert.equal(typeof region.clipboard.prepare, "function");

  assert.ok(selectLiveSurface(f.session as never, surface, Date.now()));
  const frameApproval = createMinimapApproval(minimap.approval, f.screen);
  assert.ok(frameApproval);
  f.services.dispose();
});

test("revocation, privacy withdrawal, and view-only discard the previous frame", () => {
  for (const withdraw of [
    (f: ReturnType<typeof fixture>) => f.revoke(),
    (f: ReturnType<typeof fixture>) => f.setPrivacy(true),
    (f: ReturnType<typeof fixture>) => f.setViewOnly(true),
    (f: ReturnType<typeof fixture>) => f.closeChannel(false),
  ]) {
    const f = fixture();
    f.approve();
    const surface = f.services.services.getSnapshot()!.surface!;
    const minimapCapability = surface.minimap!.getSnapshot()!.approval.capability;
    const grant = syntheticCaptureGrant(minimapCapability)!;
    const oldMinimap = surface.minimap!;
    const oldRegion = surface.region!;
    assert.ok(grant.current());
    withdraw(f);
    assert.equal(f.services.services.getSnapshot(), null);
    assert.equal(grant.current(), undefined);
    assert.equal(syntheticCaptureGrant(minimapCapability), undefined);
    assert.equal(oldMinimap.getSnapshot(), undefined);
    assert.equal(oldRegion.getSnapshot(), undefined);
    f.services.dispose();
  }
});

test("canvas or display replacement invalidates the old surface until a fresh host approval", () => {
  const f = fixture();
  f.approve();
  const first = f.services.services.getSnapshot()!;
  const firstCapability = first.surface!.minimap!.getSnapshot()!.approval.capability;
  const firstGrant = syntheticCaptureGrant(firstCapability)!;
  f.setCanvas({ width: 320, height: 180 } as unknown as HTMLCanvasElement);
  // Replacing the primary canvas rotates the surface epoch and clears approval;
  // the old grant must not bind the replacement canvas.
  assert.equal(f.services.services.getSnapshot(), null);
  assert.equal(syntheticCaptureGrant(firstCapability), undefined);
  assert.equal(firstGrant.current(), undefined);

  f.approve({ surface: 6, grant: 2 });
  const moved = f.services.services.getSnapshot();
  assert.ok(moved);
  assert.equal(moved.surface!.minimap!.getSnapshot()!.canvas, f.canvas());
  assert.equal(moved.surface!.region!.getSnapshot()!.canvas, f.canvas());
  assert.notEqual(moved.surface!.minimap!.getSnapshot()!.approval.capability, firstCapability);
  assert.equal(syntheticCaptureGrant(moved.surface!.minimap!.getSnapshot()!.approval.capability)?.current()?.active, true);

  // A display swap rotates the surface epoch; the old approval is not relabeled.
  const beforeSwap = f.services.services.getSnapshot()!;
  const oldGrant = syntheticCaptureGrant(beforeSwap.surface!.minimap!.getSnapshot()!.approval.capability)!;
  f.setDisplay(f.displayB);
  assert.equal(f.services.services.getSnapshot(), null);
  assert.equal(oldGrant.current(), undefined);
  f.approve({ display: 0, surface: 7, grant: 3 });
  const next = f.services.services.getSnapshot();
  assert.ok(next);
  assert.equal(next.surface!.display, f.displayB);
  assert.equal(next.surface!.minimap!.getSnapshot()!.approval.surfaceId, "host:0:7");
  assert.equal(syntheticCaptureGrant(next.surface!.minimap!.getSnapshot()!.approval.capability)?.current()?.active, true);
  f.services.dispose();
});

test("provider rejects an approval pinned to a previous surface epoch until a fresh grant arrives", () => {
  const f = fixture();
  f.approve();
  const first = f.services.services.getSnapshot()!;
  const firstCapability = first.surface!.minimap!.getSnapshot()!.approval.capability;
  const firstGrant = syntheticCaptureGrant(firstCapability)!;
  assert.ok(firstGrant.current());

  f.rotateEpoch();
  assert.equal(f.services.services.getSnapshot(), null);
  assert.equal(firstGrant.current(), undefined);
  assert.equal(syntheticCaptureGrant(firstCapability), undefined);

  f.approve({ surface: 6, grant: 2 });
  const fresh = f.services.services.getSnapshot();
  assert.ok(fresh);
  assert.equal(fresh.surface!.minimap!.getSnapshot()!.approval.surfaceId, "host:0:6");
  assert.notEqual(fresh.surface!.minimap!.getSnapshot()!.approval.capability, firstCapability);
  f.services.dispose();
});

test("reconnect and session end leave no stale frame or grant", () => {
  const f = fixture();
  f.approve();
  const oldCapability = f.services.services.getSnapshot()!.surface!.minimap!.getSnapshot()!.approval.capability;
  const oldGrant = syntheticCaptureGrant(oldCapability)!;
  f.reconnect();
  assert.equal(f.services.services.getSnapshot(), null);
  assert.equal(oldGrant.current(), undefined);
  assert.equal(syntheticCaptureGrant(oldCapability), undefined);
  f.approve({ surface: 9, grant: 3 });
  const active = f.services.services.getSnapshot();
  assert.ok(active);
  assert.equal(active.qualityConnection, 2);
  assert.equal(active.transportEpoch, 8);
  const activeCapability = active.surface!.minimap!.getSnapshot()!.approval.capability;
  const activeGrant = syntheticCaptureGrant(activeCapability)!;
  f.end();
  assert.equal(f.services.services.getSnapshot(), null);
  assert.equal(activeGrant.current(), undefined);
  assert.equal(syntheticCaptureGrant(activeCapability), undefined);
  f.services.dispose();
});
