import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { INPUT_PROTECTION_REQUIRED_DETAIL, reportsInputProtectionRequired } from "../src/lib/input-protection.ts";
import { ConnectionAttempt } from "../src/lib/connection-attempt.ts";
import { bestCodec, codecUsable, decoderSupport } from "../src/lib/codec.ts";
import { rivVideoMask } from "../src/lib/riv.ts";
import { ApplicationWindow } from "../src/lib/application-window.ts";
import { extensionResolution, oriented, validVirtualLayout } from "../src/lib/connection-form.ts";
import { renderPlan } from "../src/lib/enhance.ts";
import { fitSize, stricter, viewMaxShort } from "../src/lib/fit.ts";
import * as media from "../src/lib/media.ts";
import {
  applyWindowPlacement, captureWindowPlacement, monitorLayoutKey, readMonitorLayout, resolveMonitorLayout, resolveMonitorSelection,
} from "../src/lib/monitor-layout.ts";
import { hitTest, layoutTiles, placeDisplays } from "../src/lib/screens.ts";
import { RemoteInput } from "../src/lib/input.ts";
import { LocalCursor } from "../src/lib/cursor.ts";
import { FILE_ERRORS } from "../src/lib/file-protocol.ts";
import { LocalFiles } from "../src/lib/files.ts";
import { createSessionFileDropBinding } from "../src/lib/session-file-drop-provider.ts";
import { createHostCaptureServices } from "../src/lib/session-capture-approval.ts";
import { createRemotePowerProvider } from "../src/lib/remote-power-provider.ts";
import { composeSessionServices } from "../src/lib/session-services.ts";
import { syntheticCaptureGrant } from "../src/lib/capture-access.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const consoleSource = readFileSync(new URL("../src/lib/console.ts", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "");
const consoleScript = stripTypeScriptTypes(consoleSource).replace(/\bexport\s+/g, "").replace(/import\.meta\.env\.DEV/g, "false").replace(/import\.meta\.env\.RETE_REGION_CAPTURE_INCLUDED/g, "true").replace(/import\.meta\.env\.VITE_RETE_SCREEN_OCR/g, "false").replace(/import\.meta\.env\.VITE_RETE_LOCAL_PRINT/g, "false");
const ConsoleLink = vm.runInNewContext(consoleScript + "\nConsoleLink", {
  FILE_ERRORS, DOMException, crypto, createSessionFileDropBinding, createHostCaptureServices,
  createRemotePowerProvider, composeSessionServices,
});

const sessionJs = viewerFitSessionSource() + "\nglobalThis.RemoteSession = RemoteSession;";

/** Minimal DOM-free RemoteSession harness for driving real SessionEvents. */
function realSessionHarness() {
  let sink: any;
  let resolve: (value: any) => void = () => {};
  const calls: any[] = [];
  const timers: (() => void)[] = [];
  const storeState: any = { enhance: "off", ...decoderSupport(["h264", "h265"], []), softwareCursor: false, playRemoteSound: true };
  const sandbox: any = {
    console, performance, clearTimeout, setTimeout, queueMicrotask, ConnectionAttempt, ApplicationWindow, oriented, extensionResolution,
    validVirtualLayout, INPUT_PROTECTION_REQUIRED_DETAIL, reportsInputProtectionRequired, toolbarModuleEnabled: () => true,
    applyWindowPlacement, captureWindowPlacement, monitorLayoutKey, readMonitorLayout, resolveMonitorLayout, resolveMonitorSelection,
    t: (key: string) => key,
    watchLocalScreen() { return () => {}; },
    fitSize, stricter, viewMaxShort, renderPlan, media, hitTest, layoutTiles, placeDisplays, RemoteInput, devicePixelRatio: 1,
    codecUsable: () => true, bestCodec: () => "h264", rivVideoMask,
    RECOVERS: { captureRecovered: "captureFailed", audioRecovered: "audioFailed" },
    store: { get: () => storeState, setWebDecoders: (web: any) =>
      Object.assign(storeState, decoderSupport(web, storeState.nativeDecoders)) },
    MAX_PADS: 4,
    gamepads: { claim: () => calls.push(["claim"]), release: () => calls.push(["release"]), resync: () => calls.push(["resync"]),
      rumble: () => {} },
    toProblem: (e: any) => e,
    api: {
      kind: "desktop",
      connect: (c: any, o: any, _view: any, onEvent: any, clipboard: boolean) => {
        sink = onEvent;
        return new Promise((res) => { resolve = res; });
      },
      command: async (c: any) => { calls.push([c.cmd, c.sid]); },
    },
    loadModuleEntry: (id: string) => {
      if (id === "app.remote") return Promise.resolve({ ApplicationWindow });
      if (id === "media.camera") return Promise.resolve({ CameraCapture: sandbox.CameraCapture });
      if (id === "media.mic") return Promise.resolve({ MicCapture: sandbox.MicCapture });
      if (id === "clipboard.files") return Promise.resolve({ LocalFiles: class {}, download: async () => null });
      return Promise.reject(new Error(id));
    },
    window: { setTimeout: (fn: () => void) => { timers.push(fn); return timers.length; } },
  };
  vm.runInNewContext(sessionJs, sandbox);
  const session = Object.create(sandbox.RemoteSession.prototype);
  const mediaStub = {
    setLayout() {}, setNativeVideo() {}, requestKeyframe() {}, requestFrameSize() {}, setAudio() {}, setSync() {},
    setScreenOutput() {}, addCanvas() {}, dispose() {},
  };
  const create = (mode = "desktop") => {
    sandbox.document = { createElement: () => Object.assign(new EventTarget(), {
      style: {}, remove() {}, appendChild() {}, focus() {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
    }) };
    sandbox.ViewScroll = class { detach() {} };
    sandbox.AudioOutput = class { enable() {} disable() {} };
    sandbox.MicCapture = class {};
    sandbox.CameraCapture = class { start() {} stop() {} };
    sandbox.api.view = () => mediaStub;
    const created = new sandbox.RemoteSession({ server: "a:4433", link: sandbox.api }, "123456", {}, {}, null, mode);
    created.camera = new sandbox.CameraCapture();
    created.mic = new sandbox.MicCapture();
    created.appWindowClass = ApplicationWindow;
    return created;
  };
  return { session, create, calls, timers, store: storeState, sandbox, get eventSink() { return sink; },
    event: (ev: any) => sink(ev), resolve: () => resolve({ sid: 7, resume: [], hostName: "host", hostOs: "Linux", safety: "1" }) };
}

function providerFixture(options: { kind?: "web" | "desktop"; direct?: boolean } = {}) {
  const h = realSessionHarness();
  const session = h.create("desktop");
  h.sandbox.api.transportEpoch = 2;
  const channel = { sid: 7 };
  const link = Object.assign(Object.create(ConsoleLink.prototype), {
    kind: options.kind ?? "web",
    connected: true,
    disposed: false,
    chans: new Map([[1, channel]]),
    local: [],
  });
  Object.defineProperty(link, "transportEpoch", {
    get: () => h.sandbox.api.transportEpoch,
    set: (value: number) => { h.sandbox.api.transportEpoch = value; },
    configurable: true,
  });
  Object.assign(session, {
    id: "session-drop-1",
    state: "live",
    sid: 7,
    qualityHello: true,
    qualityConnectionId: 3,
    viewOnlyLocked: false,
    stats: { ...session.stats, direct: options.direct ?? true },
  });
  const providers = link.sessionProviders(session);
  assert.ok(providers);
  assert.ok(providers.fileDrop);
  const signal = (filesManager: unknown, clipboardFiles: unknown) =>
    session.onEvent({ type: "fileTransfer", filesManager, clipboardFiles });
  return { h, session, link, channel, providers, fileDrop: providers.fileDrop, signal };
}

const helloEvent = {
  type: "hello", hostname: "pc", os: "Windows", version: "1", displays: [], current: 0, shown: [],
  maxStreams: 1, codecs: ["h264"], platform: "windows", touch: false, actions: [],
};

test("sessionProviders returns null without a matching live desktop channel", () => {
  const f = providerFixture();
  assert.ok(f.link.sessionProviders(f.session));

  f.link.chans.clear();
  assert.equal(f.link.sessionProviders(f.session), null);

  f.link.chans.set(1, f.channel);
  f.session.state = "connecting";
  assert.equal(f.link.sessionProviders(f.session), null);
  f.session.state = "live";
  f.session.kind = "web";
  assert.equal(f.link.sessionProviders(f.session), null);
});

test("real ConsoleLink fileDrop publishes only from fileTransfer events and withdraws on revoke", async () => {
  const f = providerFixture();
  assert.equal(f.session.fileTransfer, null);
  assert.equal(f.fileDrop.getSnapshot(), undefined);

  const notifications: boolean[] = [];
  const off = f.fileDrop.subscribe(() => notifications.push(f.fileDrop.getSnapshot() !== undefined));

  f.signal(true, true);
  const first = f.fileDrop.getSnapshot();
  assert.ok(first);
  assert.equal(first.session, f.session);
  assert.equal(first.epoch, 3);
  assert.equal(first.transportEpoch, 2);
  assert.equal(first.access.enabled, true);
  assert.equal(first.access.platform, "web");
  assert.equal(first.access.route, "direct");
  assert.equal(first.access.filePolicy, "allow");
  assert.deepEqual(plain(first.access.directions), { upload: true, download: true });
  assert.deepEqual(plain(first.access.negotiated), { independent: true, clipboard: true });
  assert.equal(notifications.at(-1), true);

  // A read handle bound to the published grant stops working once approval withdraws.
  const grant = first;
  const staged = {
    items: [{ kind: "file", getAsFile: () => new File([Uint8Array.from([7, 8, 9, 10])], "sample.bin"), webkitGetAsEntry: () => null }],
  };
  const files = LocalFiles.fromStagedDrop(staged as unknown as DataTransfer, 7, () => f.fileDrop.getSnapshot() === grant);
  assert.ok(files);
  files.bindChannel(7, f.channel, () => f.fileDrop.getSnapshot() === grant);
  const bytes = await files.read(["sample.bin"], 0, 4, 7, () => f.fileDrop.getSnapshot() === grant);
  assert.deepEqual([...bytes], [7, 8, 9, 10]);

  f.signal(false, true);
  assert.equal(f.fileDrop.getSnapshot(), undefined);
  assert.equal(f.session.fileTransfer?.filesManager, false);
  assert.equal(notifications.at(-1), false);
  await assert.rejects(files.read(["sample.bin"], 0, 4, 7, () => f.fileDrop.getSnapshot() === grant));

  f.signal(true, true);
  const republished = f.fileDrop.getSnapshot();
  assert.ok(republished);
  assert.notEqual(republished, first);
  assert.equal(republished.epoch, 3);
  assert.equal(notifications.at(-1), true);
  off();
});

test("clipboardFiles negotiation and route follow host signals without inventing approval", () => {
  const f = providerFixture();
  const seen: boolean[] = [];
  const off = f.fileDrop.subscribe(() => seen.push(f.fileDrop.getSnapshot() !== undefined));

  f.signal(true, true);
  const granted = f.fileDrop.getSnapshot();
  assert.ok(granted);
  assert.equal(granted.access.route, "direct");

  f.signal(true, false);
  const negotiatedOff = f.fileDrop.getSnapshot();
  assert.ok(negotiatedOff);
  assert.notEqual(negotiatedOff, granted);
  assert.deepEqual(plain(negotiatedOff.access.negotiated), { independent: true, clipboard: false });

  f.signal(true, true);
  const renewed = f.fileDrop.getSnapshot();
  assert.ok(renewed);
  assert.deepEqual(plain(renewed.access.negotiated), { independent: true, clipboard: true });
  assert.equal(seen.at(-1), true);
  off();

  const relay = providerFixture({ direct: false });
  relay.signal(true, true);
  assert.equal(relay.fileDrop.getSnapshot()?.access.route, "relay");
});

test("sid, channel, qualityConnection and transportEpoch changes invalidate the pinned provider", () => {
  const mutations: Array<[string, (f: ReturnType<typeof providerFixture>) => void]> = [
    ["sid", (f) => { f.session.sid = 8; }],
    ["channel", (f) => { f.link.chans.set(1, { sid: 7 }); }],
    ["channel removed", (f) => { f.link.chans.delete(1); }],
    ["qualityConnection", (f) => { f.session.qualityConnectionId = 4; }],
    ["transportEpoch", (f) => { f.h.sandbox.api.transportEpoch = 3; }],
  ];
  for (const [name, mutate] of mutations) {
    const f = providerFixture();
    f.signal(true, true);
    assert.ok(f.fileDrop.getSnapshot(), name);
    let notifications = 0;
    const off = f.fileDrop.subscribe(() => { notifications++;
      assert.equal(f.fileDrop.getSnapshot(), undefined, name);
    });
    mutate(f);
    f.session.emit();
    assert.equal(f.fileDrop.getSnapshot(), undefined, name);
    assert.ok(notifications >= 1, name);
    off();
  }
});

test("sessionProviders disposes capture services when file-drop binding creation throws", () => {
  let disposed = 0;
  const FailConsoleLink = vm.runInNewContext(consoleScript + "\nConsoleLink", {
    FILE_ERRORS, DOMException, crypto, createRemotePowerProvider, composeSessionServices,
    createSessionFileDropBinding: () => { throw new Error("binding failed"); },
    createHostCaptureServices: () => ({
      services: { getSnapshot: () => null, subscribe: () => () => {} },
      dispose: () => { disposed++; },
    }),
  });
  const link = Object.assign(Object.create(FailConsoleLink.prototype), {
    kind: "desktop",
    connected: true,
    disposed: false,
    chans: new Map([[1, { sid: 7 }]]),
    local: [],
    transportEpoch: 2,
  });
  const session = {
    kind: "desktop", state: "live", mode: "desktop", sid: 7,
    qualityConnection: 3, transportEpoch: 2,
    subscribe: () => () => {},
  };
  assert.equal(link.sessionProviders(session), null);
  assert.equal(disposed, 1);
});

test("sessionProviders requires ready non-negative integer epochs before pinning a binding", () => {
  for (const value of [null, undefined, -1, 1.5, Number.NaN, "3", Number.MAX_SAFE_INTEGER + 1]) {
    const f = providerFixture();
    Object.assign(f.session, { qualityConnectionId: value });
    assert.equal(f.link.sessionProviders(f.session), null, `qualityConnection ${String(value)}`);
  }
  for (const value of [null, undefined, -1, 1.5, Number.NaN, "2"]) {
    const f = providerFixture();
    f.h.sandbox.api.transportEpoch = value;
    assert.equal(f.link.sessionProviders(f.session), null, `transportEpoch ${String(value)}`);
  }

  // Rejecting an unready session must not pin a permanently dead binding:
  // once the epoch is ready again, a fresh provider publishes grants.
  const ready = providerFixture();
  ready.session.qualityConnectionId = null;
  assert.equal(ready.link.sessionProviders(ready.session), null);
  ready.session.qualityConnectionId = 5;
  const providers = ready.link.sessionProviders(ready.session);
  assert.ok(providers);
  ready.signal(true, true);
  assert.equal(providers.fileDrop.getSnapshot()?.epoch, 5);
});

test("malformed fileTransfer payload clears prior approval and notifies subscribers", () => {
  const f = providerFixture();
  f.signal(true, true);
  assert.ok(f.fileDrop.getSnapshot());
  const notifications: boolean[] = [];
  const off = f.fileDrop.subscribe(() => notifications.push(f.fileDrop.getSnapshot() !== undefined));
  f.signal(true, "yes");
  assert.equal(f.session.fileTransfer, null);
  assert.equal(f.fileDrop.getSnapshot(), undefined);
  assert.equal(notifications.at(-1), false);
  off();
});

test("closed events and quality connection resets clear fileTransfer state while hello preserves it", () => {
  const invalid = providerFixture();
  invalid.signal(1, true);
  assert.equal(invalid.session.fileTransfer, null);
  assert.equal(invalid.fileDrop.getSnapshot(), undefined);

  const retained = providerFixture();
  retained.signal(true, true);
  assert.ok(retained.fileDrop.getSnapshot());
  retained.session.onEvent(helloEvent);
  assert.deepEqual(plain(retained.session.fileTransfer), { filesManager: true, clipboardFiles: true });
  assert.ok(retained.fileDrop.getSnapshot());
  retained.session.state = "reconnecting";
  retained.session.onEvent(helloEvent);
  assert.deepEqual(plain(retained.session.fileTransfer), { filesManager: true, clipboardFiles: true });
  assert.ok(retained.fileDrop.getSnapshot());

  retained.session.clearQualityConnection();
  retained.session.emit();
  assert.equal(retained.session.fileTransfer, null);
  assert.equal(retained.fileDrop.getSnapshot(), undefined);

  // Starting a reconnect clears approval before the new connection's events.
  const reconnecting = providerFixture();
  reconnecting.signal(true, true);
  assert.ok(reconnecting.fileDrop.getSnapshot());
  void reconnecting.session.start();
  assert.equal(reconnecting.session.fileTransfer, null);
  assert.equal(reconnecting.fileDrop.getSnapshot(), undefined);

  for (const retry of [false, true]) {
    const f = providerFixture();
    f.signal(true, true);
    assert.ok(f.fileDrop.getSnapshot());
    f.session.onEvent({ type: "closed", reason: { kind: "serverLost" }, retry });
    assert.equal(f.session.fileTransfer, null);
    assert.equal(f.fileDrop.getSnapshot(), undefined);
  }
});

test("fileTransfer approval arriving before hello is retained and grants once live with a channel", async () => {
  const h = realSessionHarness();
  const session = h.create("desktop");
  session.viewOnlyLocked = false;
  h.sandbox.api.transportEpoch = 2;
  const channel = { sid: 7 };
  const link = Object.assign(Object.create(ConsoleLink.prototype), {
    kind: "web",
    connected: true,
    disposed: false,
    chans: new Map([[1, channel]]),
    local: [],
  });
  Object.defineProperty(link, "transportEpoch", {
    get: () => h.sandbox.api.transportEpoch,
    set: (value: number) => { h.sandbox.api.transportEpoch = value; },
    configurable: true,
  });

  const connecting = session.start();
  h.event({ type: "fileTransfer", filesManager: true, clipboardFiles: true });
  assert.deepEqual(plain(session.fileTransfer), { filesManager: true, clipboardFiles: true });
  assert.equal(session.qualityConnection, null);
  assert.equal(link.sessionProviders(session), null);

  h.event(helloEvent);
  assert.deepEqual(plain(session.fileTransfer), { filesManager: true, clipboardFiles: true });

  h.resolve();
  await connecting;
  // The host announces its initial view-only state before file-transfer notices.
  h.event({ type: "viewOnly", on: false, locked: false });
  assert.equal(session.sid, 7);
  assert.ok(Number.isSafeInteger(session.qualityConnection));
  const providers = link.sessionProviders(session);
  assert.ok(providers);
  assert.ok(providers.fileDrop);
  const grant = providers.fileDrop.getSnapshot();
  assert.ok(grant);
  assert.equal(grant.session, session);
  assert.equal(grant.epoch, session.qualityConnection);
  assert.equal(grant.transportEpoch, 2);
  assert.equal(grant.access.enabled, true);
});

test("host captureApproval events bind the real session surface and withdraw on display change or close", () => {
  const f = providerFixture();
  const display = { index: 0, name: "DISPLAY-A", x: 0, y: 0, width: 1920, height: 1080, primary: true };
  f.session.onEvent({ type: "displays", displays: [display], current: 0, shown: [0] });
  assert.ok(f.providers.services);
  assert.equal(f.providers.services.getSnapshot(), null, "no approval before the host grant");

  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 5, grant: 1 });
  const stored = f.session.captureApproval;
  assert.ok(stored);
  assert.equal(stored.display, 0);
  assert.equal(stored.surface, 5);
  assert.equal(stored.grant, 1);
  assert.equal(stored.surfaceEpoch, f.session.surfaceEpoch);
  const snapshot = f.providers.services.getSnapshot();
  assert.ok(snapshot);
  assert.equal(snapshot.session, f.session);
  assert.equal(snapshot.qualityConnection, 3);
  assert.equal(snapshot.transportEpoch, 2);
  assert.equal(snapshot.surface?.display, display);
  assert.ok(snapshot.surface?.minimap?.getSnapshot());
  assert.ok(snapshot.surface?.region?.getSnapshot());
  const oldMinimap = snapshot.surface!.minimap!;
  const oldCapability = oldMinimap.getSnapshot()!.approval.capability;

  // A malformed payload fails closed rather than keeping the stale approval.
  f.session.onEvent({ type: "captureApproval", approved: true, display: -1, surface: 5, grant: 1 });
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services.getSnapshot(), null);
  assert.equal(oldMinimap.getSnapshot(), undefined);
  assert.equal(syntheticCaptureGrant(oldCapability), undefined);

  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 6, grant: 2 });
  assert.ok(f.providers.services.getSnapshot());
  f.session.onEvent({ type: "captureApproval", approved: false, display: 0, surface: 6, grant: 3 });
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services.getSnapshot(), null);

  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 7, grant: 4 });
  assert.ok(f.providers.services.getSnapshot());
  f.session.onEvent({
    type: "displays",
    displays: [{ ...display, width: 2560, height: 1440 }],
    current: 0,
    shown: [0],
  });
  // The display event rotates the surface epoch and clears the approval; a
  // later host grant is required before any frame is shown again.
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services.getSnapshot(), null);

  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 8, grant: 5 });
  assert.ok(f.providers.services.getSnapshot());
  f.session.onEvent({ type: "closed", reason: { kind: "serverLost" }, retry: false });
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services.getSnapshot(), null);
});

test("primary canvas replacement rotates the surface epoch and requires a fresh capture approval", () => {
  const f = providerFixture();
  const display = { index: 0, name: "DISPLAY-A", x: 0, y: 0, width: 1920, height: 1080, primary: true };
  f.session.onEvent({ type: "displays", displays: [display], current: 0, shown: [0] });
  f.session.onEvent({ type: "viewOnly", on: false, locked: false });
  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 5, grant: 1 });
  const snapshot = f.providers.services!.getSnapshot();
  assert.ok(snapshot);
  const oldEpoch = f.session.surfaceEpoch;
  const oldCanvas = f.session.captureCanvas;
  const oldCapability = snapshot.surface!.minimap!.getSnapshot()!.approval.capability;
  const oldGrant = syntheticCaptureGrant(oldCapability)!;
  assert.ok(oldGrant.current());

  // Replace the primary canvas in place (stream move / popout / same-size).
  f.session.placeCanvases([0], true);
  f.session.emit();
  assert.notEqual(f.session.captureCanvas, oldCanvas);
  assert.notEqual(f.session.surfaceEpoch, oldEpoch);
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services!.getSnapshot(), null);
  assert.equal(oldGrant.current(), undefined);
  assert.equal(syntheticCaptureGrant(oldCapability), undefined);

  // Only a fresh host approval binds the replacement canvas.
  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 6, grant: 2 });
  const fresh = f.providers.services!.getSnapshot();
  assert.ok(fresh);
  assert.equal(fresh.surface!.minimap!.getSnapshot()!.canvas, f.session.captureCanvas);
  assert.notEqual(fresh.surface!.minimap!.getSnapshot()!.approval.capability, oldCapability);
  assert.equal(syntheticCaptureGrant(fresh.surface!.minimap!.getSnapshot()!.approval.capability)?.current()?.active, true);
});

test("view-only transitions clear capture approval and late or ineligible notices are ignored", () => {
  const f = providerFixture();
  const display = { index: 0, name: "DISPLAY-A", x: 0, y: 0, width: 1920, height: 1080, primary: true };
  f.session.onEvent({ type: "displays", displays: [display], current: 0, shown: [0] });
  f.session.onEvent({ type: "viewOnly", on: false, locked: false });
  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 5, grant: 1 });
  assert.ok(f.session.captureApproval);

  // The getter guards session state even before the stored approval is cleared.
  f.session.state = "reconnecting";
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services!.getSnapshot(), null);
  f.session.state = "live";
  assert.ok(f.session.captureApproval);

  // Entering view-only clears approval and rejects a late approval notice.
  f.session.onEvent({ type: "viewOnly", on: true, locked: false });
  assert.equal(f.session.captureApproval, null);
  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 6, grant: 2 });
  assert.equal(f.session.captureApproval, null);
  assert.equal(f.providers.services!.getSnapshot(), null);

  // Exiting view-only keeps the previous approval cleared; a fresh one is accepted.
  f.session.onEvent({ type: "viewOnly", on: false, locked: false });
  assert.equal(f.session.captureApproval, null);
  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 7, grant: 3 });
  assert.ok(f.session.captureApproval);

  // Locked view-only clears and rejects late events too.
  f.session.onEvent({ type: "viewOnly", on: true, locked: true });
  assert.equal(f.session.captureApproval, null);
  f.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 8, grant: 4 });
  assert.equal(f.session.captureApproval, null);

  // A pending view-only transition rejects a late approval.
  const pending = providerFixture();
  pending.session.onEvent({ type: "displays", displays: [display], current: 0, shown: [0] });
  pending.session.onEvent({ type: "viewOnly", on: false, locked: false });
  pending.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 9, grant: 5 });
  assert.ok(pending.session.captureApproval);
  pending.session.setViewOnly(true);
  assert.equal(pending.session.viewOnlyPending, true);
  assert.equal(pending.session.captureApproval, null);
  pending.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 10, grant: 6 });
  assert.equal(pending.session.captureApproval, null);

  // A disposed session rejects late approvals.
  const disposed = providerFixture();
  disposed.session.onEvent({ type: "displays", displays: [display], current: 0, shown: [0] });
  disposed.session.onEvent({ type: "viewOnly", on: false, locked: false });
  (disposed.session as unknown as { disposed: boolean }).disposed = true;
  disposed.session.onEvent({ type: "captureApproval", approved: true, display: 0, surface: 11, grant: 7 });
  assert.equal(disposed.session.captureApproval, null);
});
