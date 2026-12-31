// Capture layer device selection tests: no real devices, all use fake tracks, fake mediaDevices, and fake timelines.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import type { MicError } from "../src/lib/mic.ts";
import type { CameraError } from "../src/lib/camera.ts";

async function loadCaptures() {
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (specifier === "./mic-worklet?worker&url" && context.parentURL?.endsWith("/src/lib/mic.ts"))
        return { shortCircuit: true, url: 'data:text/javascript,export default "mock-worklet"' };
      return next(specifier, context);
    },
  });
  try {
    const mic = await import("../src/lib/mic.ts");
    const camera = await import("../src/lib/camera.ts");
    return { MicCapture: mic.MicCapture, CameraCapture: camera.CameraCapture };
  } finally {
    hooks.deregister();
  }
}

const { MicCapture, CameraCapture } = await loadCaptures();

type Kind = "audio" | "video";

class FakeTrack {
  readonly kind: Kind;
  readonly label: string;
  readonly deviceId: string | undefined;
  stopCount = 0;
  onended: (() => void) | null = null;
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(kind: Kind, options: { deviceId?: string; label?: string } = {}) {
    this.kind = kind;
    this.deviceId = options.deviceId;
    this.label = options.label ?? "";
  }

  stop() {
    this.stopCount++;
  }

  getSettings(): MediaTrackSettings {
    return this.deviceId === undefined ? {} : { deviceId: this.deviceId };
  }

  addEventListener(type: string, fn: () => void) {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn);
  }

  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string) {
    if (type === "ended") this.onended?.();
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
}

function fakeStream(tracks: FakeTrack[]): MediaStream {
  return {
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
  } as unknown as MediaStream;
}

class FakeMediaDevices {
  calls: MediaStreamConstraints[] = [];
  devices: Array<{ kind: string; deviceId: string }> = [];
  readonly listeners = new Set<() => void>();
  gum: (constraints: MediaStreamConstraints) => Promise<MediaStream> = () =>
    Promise.reject(new Error("getUserMedia not configured"));

  getUserMedia(constraints: MediaStreamConstraints): Promise<MediaStream> {
    this.calls.push(constraints);
    return this.gum(constraints);
  }

  enumerateDevices(): Promise<Array<{ kind: string; deviceId: string }>> {
    return Promise.resolve(this.devices.slice());
  }

  addEventListener(type: string, fn: () => void) {
    if (type === "devicechange") this.listeners.add(fn);
  }

  removeEventListener(type: string, fn: () => void) {
    if (type === "devicechange") this.listeners.delete(fn);
  }

  emit(type: string) {
    if (type !== "devicechange") return;
    for (const fn of [...this.listeners]) fn();
  }

  listenerCount(): number {
    return this.listeners.size;
  }
}

let md: FakeMediaDevices;

class FakeAudioContext {
  readonly destination = {};
  readonly audioWorklet = { addModule: async (_url: string) => {} };
  closeCount = 0;
  createMediaStreamSource() {
    return { connect() {} };
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    this.closeCount++;
    return Promise.resolve();
  }
}

class FakeAudioWorkletNode {
  readonly port = { onmessage: null as ((event: { data: { type: string } }) => void) | null, postMessage(_msg: unknown) {} };
  disconnected = false;
  connect() {}
  disconnect() {
    this.disconnected = true;
  }
}

class FakeReader {
  cancelled = false;
  read(): Promise<ReadableStreamReadResult<VideoFrame>> {
    return Promise.resolve({ done: false, value: new ArrayBuffer(1) as unknown as VideoFrame });
  }
  cancel() {
    this.cancelled = true;
    return Promise.resolve();
  }
}

const readers: FakeReader[] = [];

class FakeProcessor {
  readonly readable: { getReader: () => FakeReader };
  constructor() {
    const reader = new FakeReader();
    readers.push(reader);
    this.readable = { getReader: () => reader };
  }
}

const fakeVideoElement = {
  muted: false,
  playsInline: false,
  srcObject: null as unknown,
  cancelVideoFrameCallback() {},
};

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function namedError(name: string): Error {
  if (typeof DOMException !== "undefined") return new DOMException("mock", name);
  const error = new Error("mock");
  error.name = name;
  return error;
}

async function reasonOf(promise: Promise<unknown>): Promise<unknown> {
  let rejected = false;
  let reason: unknown;
  try {
    await promise;
  } catch (e) {
    rejected = true;
    reason = e;
  }
  assert.equal(rejected, true, "expected the promise to reject");
  return reason;
}

function selectedExact(constraints: MediaStreamConstraints, key: Kind): unknown {
  const value = constraints[key];
  if (!value || typeof value !== "object") return undefined;
  const deviceId = (value as MediaTrackConstraints).deviceId;
  if (!deviceId || typeof deviceId !== "object" || Array.isArray(deviceId)) return undefined;
  return (deviceId as ConstrainDOMStringParameters).exact;
}

function installMicGlobals() {
  (globalThis as Record<string, unknown>).AudioContext = FakeAudioContext;
  (globalThis as Record<string, unknown>).AudioWorkletNode = FakeAudioWorkletNode;
}

function installCameraGlobals() {
  (globalThis as Record<string, unknown>).VideoFrame = class FakeVideoFrame {};
  (globalThis as Record<string, unknown>).OffscreenCanvas = class FakeOffscreenCanvas {
    convertToBlob() {}
  };
  (globalThis as Record<string, unknown>).MediaStreamTrackProcessor = FakeProcessor;
  (globalThis as Record<string, unknown>).document = { createElement: () => fakeVideoElement };
}

beforeEach(() => {
  md = new FakeMediaDevices();
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: md }, configurable: true, writable: true });
  readers.length = 0;
  installMicGlobals();
  installCameraGlobals();
});

// ---------- Microphone ----------

test("mic default route keeps the original constraints and adds no device listener", async () => {
  const track = new FakeTrack("audio", { deviceId: "default" });
  md.gum = async () => fakeStream([track]);
  const ports: Array<MessagePort | null> = [];
  const mic = new MicCapture((port) => ports.push(port));
  const ended: MicError[] = [];
  mic.onEnded = (error) => ended.push(error);

  await mic.start();

  assert.equal(md.calls.length, 1);
  assert.deepEqual(md.calls[0].audio, { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 });
  assert.deepEqual(Object.keys(md.calls[0].audio as object).sort(), ["autoGainControl", "channelCount", "echoCancellation", "noiseSuppression"]);
  assert.equal(selectedExact(md.calls[0], "audio"), undefined);
  assert.equal(mic.running, true);
  assert.equal(md.listenerCount(), 0);
  assert.equal(ports.length, 1);
  assert.ok(ports[0]);

  mic.stop();
  assert.equal(mic.running, false);
  assert.equal(track.stopCount, 1);
  assert.equal(md.listenerCount(), 0);
  assert.equal(ports[ports.length - 1], null);
  assert.deepEqual(ended, []);
});

test("mic selected device passes exact constraints, verifies settings, and stops when the device is removed", async () => {
  md.devices = [{ kind: "audioinput", deviceId: "mic-1" }];
  const track = new FakeTrack("audio", { deviceId: "mic-1" });
  md.gum = async () => fakeStream([track]);
  const ports: Array<MessagePort | null> = [];
  const mic = new MicCapture((port) => ports.push(port));
  const ended: MicError[] = [];
  mic.onEnded = (error) => ended.push(error);

  await mic.start("mic-1");

  assert.equal(selectedExact(md.calls[0], "audio"), "mic-1");
  assert.equal((md.calls[0].audio as MediaTrackConstraints).echoCancellation, true);
  assert.equal(mic.running, true);
  assert.equal(md.listenerCount(), 1);
  assert.equal(track.stopCount, 0);

  // Device still present: do nothing
  md.emit("devicechange");
  await flush();
  assert.equal(mic.running, true);
  assert.equal(track.stopCount, 0);
  assert.deepEqual(ended, []);

  // Device removed: stop capture, notify, clean up listeners
  md.devices = [];
  md.emit("devicechange");
  await flush();
  assert.equal(mic.running, false);
  assert.equal(track.stopCount, 1);
  assert.equal(md.listenerCount(), 0);
  assert.equal(ports[ports.length - 1], null);
  assert.deepEqual(ended, ["noDevice"]);

  // After stop, triggering devicechange no longer has listeners
  md.emit("devicechange");
  await flush();
  assert.deepEqual(ended, ["noDevice"]);
  assert.equal(md.listenerCount(), 0);
});

test("mic selected device rejects mismatched or missing settings and stops every track without fallback", async () => {
  md.devices = [{ kind: "audioinput", deviceId: "mic-1" }];

  // Mismatch: a different device was returned
  const wrong = new FakeTrack("audio", { deviceId: "mic-2" });
  const extra = new FakeTrack("audio", { deviceId: "mic-3" });
  md.gum = async () => fakeStream([wrong, extra]);
  const wrongPorts: Array<MessagePort | null> = [];
  const wrongMic = new MicCapture((port) => wrongPorts.push(port));
  const wrongEnded: MicError[] = [];
  wrongMic.onEnded = (error) => wrongEnded.push(error);

  assert.equal(await reasonOf(wrongMic.start("mic-1")), "noDevice");
  assert.equal(md.calls.length, 1);
  assert.equal(wrong.stopCount, 1);
  assert.equal(extra.stopCount, 1);
  assert.equal(wrongMic.running, false);
  assert.equal(wrongPorts.length, 0);
  assert.equal(md.listenerCount(), 0);
  assert.deepEqual(wrongEnded, []);

  // Missing: no deviceId in track settings
  const missing = new FakeTrack("audio");
  const missingExtra = new FakeTrack("audio", { deviceId: "mic-1" });
  md.gum = async () => fakeStream([missing, missingExtra]);
  const missingPorts: Array<MessagePort | null> = [];
  const missingMic = new MicCapture((port) => missingPorts.push(port));

  assert.equal(await reasonOf(missingMic.start("mic-1")), "noDevice");
  assert.equal(missing.stopCount, 1);
  assert.equal(missingExtra.stopCount, 1);
  assert.equal(missingMic.running, false);
  assert.equal(missingPorts.length, 0);
  assert.equal(md.listenerCount(), 0);
});

test("mic selected device denial and no-device errors leave nothing running or listening", async () => {
  for (const [name, expected] of [["NotAllowedError", "denied"], ["NotFoundError", "noDevice"], ["OverconstrainedError", "noDevice"]] as const) {
    md.calls = [];
    md.gum = async () => {
      throw namedError(name);
    };
    const ports: Array<MessagePort | null> = [];
    const mic = new MicCapture((port) => ports.push(port));
    const ended: MicError[] = [];
    mic.onEnded = (error) => ended.push(error);

    assert.equal(await reasonOf(mic.start("mic-1")), expected);
    assert.equal(md.calls.length, 1, "no fallback retry after denial or missing selected device");
    assert.equal(selectedExact(md.calls[0], "audio"), "mic-1");
    assert.equal(mic.running, false);
    assert.equal(ports.length, 0);
    assert.equal(md.listenerCount(), 0);
    assert.deepEqual(ended, []);
  }
});

test("mic stop during pending getUserMedia discards the stream and never listens", async () => {
  md.devices = [{ kind: "audioinput", deviceId: "mic-1" }];
  let resolve!: (stream: MediaStream) => void;
  md.gum = () => new Promise<MediaStream>((r) => (resolve = r));
  const ports: Array<MessagePort | null> = [];
  const mic = new MicCapture((port) => ports.push(port));

  const pending = mic.start("mic-1");
  mic.stop();
  const track = new FakeTrack("audio", { deviceId: "mic-1" });
  resolve(fakeStream([track]));
  await pending;

  assert.equal(track.stopCount, 1);
  assert.equal(mic.running, false);
  assert.equal(ports.length, 0);
  assert.equal(md.listenerCount(), 0);
});

test("mic stopping a selected stream clears the listener so a later start gets a fresh one", async () => {
  md.devices = [{ kind: "audioinput", deviceId: "mic-1" }];
  const first = new FakeTrack("audio", { deviceId: "mic-1" });
  const second = new FakeTrack("audio", { deviceId: "mic-2" });
  md.gum = async () => fakeStream([first]);
  const ports: Array<MessagePort | null> = [];
  const mic = new MicCapture((port) => ports.push(port));

  await mic.start("mic-1");
  assert.equal(md.listenerCount(), 1);
  mic.stop();
  assert.equal(md.listenerCount(), 0);
  assert.equal(first.stopCount, 1);

  md.devices = [{ kind: "audioinput", deviceId: "mic-2" }];
  md.gum = async () => fakeStream([second]);
  await mic.start("mic-2");
  assert.equal(md.listenerCount(), 1);
  assert.equal(selectedExact(md.calls[md.calls.length - 1], "audio"), "mic-2");

  md.emit("devicechange");
  await flush();
  // mic-1 is gone, but the currently selected mic-2 is still present
  assert.equal(mic.running, true);
  assert.equal(first.stopCount, 1);
  assert.equal(second.stopCount, 0);
  mic.stop();
  assert.equal(md.listenerCount(), 0);
});

// ---------- Camera ----------

test("camera default route keeps the original constraints and adds no device listener", async () => {
  const track = new FakeTrack("video", { deviceId: "default", label: "Real Cam" });
  md.gum = async () => fakeStream([track]);
  const attached: Array<[number, MessagePort | null]> = [];
  const failures: CameraError[] = [];
  const camera = new CameraCapture((gen, port) => attached.push([gen, port]), (error) => failures.push(error));

  await camera.start(5);

  assert.equal(md.calls.length, 1);
  assert.equal(md.calls[0].audio, false);
  assert.deepEqual(md.calls[0].video, { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } });
  assert.deepEqual(Object.keys(md.calls[0].video as object).sort(), ["frameRate", "height", "width"]);
  assert.equal(selectedExact(md.calls[0], "video"), undefined);
  assert.equal(attached.length, 1);
  assert.equal(attached[0][0], 5);
  assert.ok(attached[0][1]);
  assert.equal(md.listenerCount(), 0);
  assert.deepEqual(failures, []);

  camera.stop();
  assert.equal(track.stopCount, 1);
  assert.equal(attached[attached.length - 1][1], null);
  assert.equal(readers[0].cancelled, true);
  assert.equal(md.listenerCount(), 0);
});

test("camera selected device passes exact constraints, stays live while present, and stops on removal", async () => {
  md.devices = [{ kind: "videoinput", deviceId: "cam-1" }];
  const track = new FakeTrack("video", { deviceId: "cam-1", label: "USB Cam" });
  md.gum = async () => fakeStream([track]);
  const attached: Array<[number, MessagePort | null]> = [];
  const failures: CameraError[] = [];
  const camera = new CameraCapture((gen, port) => attached.push([gen, port]), (error) => failures.push(error));

  await camera.start(3, "cam-1");

  assert.equal(selectedExact(md.calls[0], "video"), "cam-1");
  assert.deepEqual((md.calls[0].video as MediaTrackConstraints).width, { ideal: 1280 });
  assert.equal((md.calls[0].video as MediaTrackConstraints).frameRate && true, true);
  assert.equal(md.calls[0].audio, false);
  assert.equal(attached.length, 1);
  assert.equal(attached[0][0], 3);
  assert.ok(attached[0][1]);
  assert.equal(md.listenerCount(), 1);
  assert.equal(track.stopCount, 0);
  assert.equal(readers.length, 1);

  md.emit("devicechange");
  await flush();
  assert.equal(track.stopCount, 0);
  assert.equal(md.listenerCount(), 1);
  assert.deepEqual(failures, []);

  md.devices = [];
  md.emit("devicechange");
  await flush();
  assert.deepEqual(failures, ["noDevice"]);
  assert.equal(track.stopCount, 1);
  assert.equal(readers[0].cancelled, true);
  assert.equal(attached[attached.length - 1][0], 3);
  assert.equal(attached[attached.length - 1][1], null);
  assert.equal(md.listenerCount(), 0);

  md.emit("devicechange");
  await flush();
  assert.deepEqual(failures, ["noDevice"]);
  assert.equal(md.listenerCount(), 0);
});

test("camera selected device rejects mismatched, missing, or absent tracks and stops every track without fallback", async () => {
  // Mismatch (one of multiple similar tracks is not the selected device)
  const wrong = new FakeTrack("video", { deviceId: "cam-2", label: "Other" });
  const extra = new FakeTrack("video", { deviceId: "cam-1", label: "Other 2" });
  md.gum = async () => fakeStream([wrong, extra]);
  const wrongAttached: Array<[number, MessagePort | null]> = [];
  const wrongFailures: CameraError[] = [];
  const wrongCamera = new CameraCapture((gen, port) => wrongAttached.push([gen, port]), (error) => wrongFailures.push(error));

  await wrongCamera.start(1, "cam-1");
  assert.equal(md.calls.length, 1);
  assert.equal(selectedExact(md.calls[0], "video"), "cam-1");
  assert.deepEqual(wrongFailures, ["noDevice"]);
  assert.equal(wrong.stopCount, 1);
  assert.equal(extra.stopCount, 1);
  assert.equal(wrongAttached.length, 0);
  assert.equal(md.listenerCount(), 0);
  assert.equal(readers.length, 0);

  // No deviceId in settings
  const missing = new FakeTrack("video", { label: "No id" });
  md.gum = async () => fakeStream([missing]);
  const missingFailures: CameraError[] = [];
  const missingCamera = new CameraCapture(() => {}, (error) => missingFailures.push(error));
  await missingCamera.start(2, "cam-1");
  assert.deepEqual(missingFailures, ["noDevice"]);
  assert.equal(missing.stopCount, 1);
  assert.equal(md.listenerCount(), 0);

  // The stream has no video track at all: audio tracks must also stop
  const audioOnly = new FakeTrack("audio", { deviceId: "cam-1" });
  md.gum = async () => fakeStream([audioOnly]);
  const noTrackFailures: CameraError[] = [];
  const noTrackCamera = new CameraCapture(() => {}, (error) => noTrackFailures.push(error));
  await noTrackCamera.start(3, "cam-1");
  assert.deepEqual(noTrackFailures, ["noDevice"]);
  assert.equal(audioOnly.stopCount, 1);
  assert.equal(md.listenerCount(), 0);
});

test("camera selected device denial and overconstrained errors do not fall back", async () => {
  for (const [name, expected] of [["NotAllowedError", "denied"], ["NotFoundError", "noDevice"], ["OverconstrainedError", "noDevice"]] as const) {
    md.calls = [];
    md.gum = async () => {
      throw namedError(name);
    };
    const attached: Array<[number, MessagePort | null]> = [];
    const failures: CameraError[] = [];
    const camera = new CameraCapture((gen, port) => attached.push([gen, port]), (error) => failures.push(error));

    await camera.start(1, "cam-1");
    assert.equal(md.calls.length, 1);
    assert.equal(selectedExact(md.calls[0], "video"), "cam-1");
    assert.deepEqual(failures, [expected]);
    assert.equal(attached.length, 0);
    assert.equal(md.listenerCount(), 0);
  }
});

test("camera stop during pending getUserMedia discards the stream and never listens", async () => {
  md.devices = [{ kind: "videoinput", deviceId: "cam-1" }];
  let resolve!: (stream: MediaStream) => void;
  md.gum = () => new Promise<MediaStream>((r) => (resolve = r));
  const attached: Array<[number, MessagePort | null]> = [];
  const failures: CameraError[] = [];
  const camera = new CameraCapture((gen, port) => attached.push([gen, port]), (error) => failures.push(error));

  const pending = camera.start(4, "cam-1");
  camera.stop();
  const track = new FakeTrack("video", { deviceId: "cam-1", label: "USB Cam" });
  resolve(fakeStream([track]));
  await pending;

  assert.equal(track.stopCount, 1);
  assert.equal(attached.length, 0);
  assert.equal(md.listenerCount(), 0);
  assert.deepEqual(failures, []);
  assert.equal(readers.length, 0);
});

test("camera replacing a selected device releases the old stream and listener, then guards only the new device", async () => {
  const first = new FakeTrack("video", { deviceId: "cam-1", label: "Cam 1" });
  const second = new FakeTrack("video", { deviceId: "cam-2", label: "Cam 2" });
  let nextStream = fakeStream([first]);
  md.gum = async () => nextStream;
  const attached: Array<[number, MessagePort | null]> = [];
  const failures: CameraError[] = [];
  const camera = new CameraCapture((gen, port) => attached.push([gen, port]), (error) => failures.push(error));

  await camera.start(1, "cam-1");
  assert.equal(md.listenerCount(), 1);
  assert.equal(readers.length, 1);

  md.devices = [{ kind: "videoinput", deviceId: "cam-2" }];
  nextStream = fakeStream([second]);
  await camera.start(2, "cam-2");

  // Old stream and old listeners cleaned up (start calls stop internally before starting new)
  assert.equal(first.stopCount, 1);
  assert.equal(readers[0].cancelled, true);
  assert.equal(md.listenerCount(), 1);
  assert.equal(selectedExact(md.calls[md.calls.length - 1], "video"), "cam-2");
  assert.equal(attached[attached.length - 1][0], 2);
  assert.ok(attached[attached.length - 1][1]);
  assert.ok(attached.some(([gen, port]) => gen === 1 && port === null));
  assert.equal(second.stopCount, 0);
  assert.equal(readers.length, 2);

  // Only removal of the new device triggers failure, and only once
  md.devices = [];
  md.emit("devicechange");
  await flush();
  assert.deepEqual(failures, ["noDevice"]);
  assert.equal(second.stopCount, 1);
  assert.equal(first.stopCount, 1);
  assert.equal(readers[1].cancelled, true);
  assert.equal(attached[attached.length - 1][0], 2);
  assert.equal(attached[attached.length - 1][1], null);
  assert.equal(md.listenerCount(), 0);
});

test("camera selected track ending while live stops everything and clears the listener", async () => {
  md.devices = [{ kind: "videoinput", deviceId: "cam-1" }];
  const track = new FakeTrack("video", { deviceId: "cam-1", label: "USB Cam" });
  md.gum = async () => fakeStream([track]);
  const attached: Array<[number, MessagePort | null]> = [];
  const failures: CameraError[] = [];
  const camera = new CameraCapture((gen, port) => attached.push([gen, port]), (error) => failures.push(error));

  await camera.start(8, "cam-1");
  assert.equal(md.listenerCount(), 1);

  track.emit("ended");
  await flush();

  assert.deepEqual(failures, ["noDevice"]);
  assert.equal(track.stopCount, 1);
  assert.equal(readers[0].cancelled, true);
  assert.equal(md.listenerCount(), 0);
  assert.equal(attached[attached.length - 1][1], null);
});

// ---------- Microphone: worklet module load hangs ----------

function deferAudioWorklet() {
  let resolveModule!: () => void;
  let signalStarted!: () => void;
  const moduleGate = new Promise<void>((resolve) => {
    resolveModule = resolve;
  });
  const moduleStarted = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const previous = (globalThis as Record<string, unknown>).AudioContext;
  class DeferredAudioContext extends FakeAudioContext {
    constructor() {
      super();
      this.audioWorklet.addModule = () => {
        signalStarted();
        return moduleGate;
      };
    }
  }
  (globalThis as Record<string, unknown>).AudioContext = DeferredAudioContext;
  return {
    started: moduleStarted,
    resolve: () => resolveModule(),
    restore: () => {
      (globalThis as Record<string, unknown>).AudioContext = previous;
    },
  };
}

test("mic stop while audioWorklet.addModule is pending releases capture immediately and never attaches", async () => {
  const track = new FakeTrack("audio", { deviceId: "default" });
  md.gum = async () => fakeStream([track]);
  const ports: Array<MessagePort | null> = [];
  const mic = new MicCapture((port) => ports.push(port));
  const ended: MicError[] = [];
  mic.onEnded = (error) => ended.push(error);
  const worklet = deferAudioWorklet();
  let pending: Promise<void> | undefined;
  try {
    pending = mic.start();
    await worklet.started;
    assert.equal(track.stopCount, 0, "capture is held while the worklet loads");

    mic.stop();

    // addModule has not completed yet: tracks must already be stopped
    assert.equal(track.stopCount, 1);
    assert.equal(mic.running, false);
    assert.equal(md.listenerCount(), 0);
    assert.equal(ports.filter((port) => port !== null).length, 0);
    assert.deepEqual(ended, []);

    worklet.resolve();
    await pending;
    await flush();

    // After module load, can no longer attach to old capture
    assert.ok(track.stopCount >= 1);
    assert.equal(mic.running, false);
    assert.equal(md.listenerCount(), 0);
    assert.equal(ports.filter((port) => port !== null).length, 0);
    assert.deepEqual(ended, []);
  } finally {
    mic.stop();
    worklet.resolve();
    await pending?.catch(() => {});
    await flush();
    worklet.restore();
  }
});

test("mic selected track ending while audioWorklet.addModule is pending releases immediately, reports noDevice once, and never attaches", async () => {
  md.devices = [{ kind: "audioinput", deviceId: "mic-1" }];
  const track = new FakeTrack("audio", { deviceId: "mic-1" });
  md.gum = async () => fakeStream([track]);
  const ports: Array<MessagePort | null> = [];
  const mic = new MicCapture((port) => ports.push(port));
  const ended: MicError[] = [];
  mic.onEnded = (error) => ended.push(error);
  const worklet = deferAudioWorklet();
  let pending: Promise<void> | undefined;
  try {
    pending = mic.start("mic-1");
    await worklet.started;

    track.emit("ended");

    // addModule has not yet completed: release immediately and notify once
    assert.equal(track.stopCount, 1);
    assert.equal(mic.running, false);
    assert.equal(md.listenerCount(), 0);
    assert.equal(ports.filter((port) => port !== null).length, 0);
    assert.deepEqual(ended, ["noDevice"]);

    worklet.resolve();
    await pending;
    await flush();

    // Still does not connect after the module finishes loading
    assert.ok(track.stopCount >= 1);
    assert.equal(mic.running, false);
    assert.equal(md.listenerCount(), 0);
    assert.equal(ports.filter((port) => port !== null).length, 0);
    assert.deepEqual(ended, ["noDevice"]);

    // Triggering ended again must not notify twice
    track.emit("ended");
    await flush();
    assert.deepEqual(ended, ["noDevice"]);
    assert.equal(ports.filter((port) => port !== null).length, 0);
  } finally {
    mic.stop();
    worklet.resolve();
    await pending?.catch(() => {});
    await flush();
    worklet.restore();
  }
});
