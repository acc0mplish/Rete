import assert from "node:assert/strict";
import { test } from "node:test";
import { attachLocalStylus } from "../src/modules/entries/stylus.ts";
import type { StylusApplicationInput } from "../src/lib/stylus-application.ts";
import type { StylusGate } from "../src/lib/stylus.ts";

type LocalGate = StylusGate & { device: object | null };
const base: LocalGate = {
  compiled: true, runtimeEnabled: true, surfaceApproved: true,
  pointerEventsSupported: true, deviceSupported: true, connection: {}, device: {},
  host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
};

type DrawOp = { op: "stroke" | "fill"; composite: string; width: number };

function fakeCanvas(width = 160, height = 120) {
  const ops: DrawOp[] = [];
  const context = {
    lineCap: "", lineJoin: "", lineWidth: 0, strokeStyle: "", fillStyle: "",
    globalCompositeOperation: "source-over",
    beginPath() {}, moveTo() {}, lineTo() {}, arc() {},
    stroke() {
      ops.push({ op: "stroke", composite: context.globalCompositeOperation,
        width: context.lineWidth });
    },
    fill() {
      ops.push({ op: "fill", composite: context.globalCompositeOperation,
        width: context.lineWidth });
    },
  };
  return {
    canvas: { width, height, getContext: (kind: string) =>
      kind === "2d" ? context : null } as unknown as HTMLCanvasElement,
    ops,
  };
}

const bounds = { left: 20, top: 40, width: 100, height: 80 };
type PointerEventType = "pointerdown" | "pointermove" | "pointerup" | "pointercancel"
  | "pointerleave" | "lostpointercapture";

function testSurface() {
  let now = 0;
  class Pen extends Event {
    constructor(type: PointerEventType, overrides: Record<string, unknown> = {}) {
      super(type);
      Object.assign(this, {
        pointerType: "pen", pointerId: 11, button: type === "pointerdown" ? 0 : -1,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: 45, clientY: 80, pressure: 0.5, tiltX: -30, tiltY: 45,
      }, overrides);
      Object.defineProperty(this, "timeStamp", { value: ++now });
    }
  }
  const view = Object.assign(new EventTarget(), {
    PointerEvent: Pen, performance: { now: () => now },
  });
  const document = Object.assign(new EventTarget(), { defaultView: view, hidden: false });
  const surface = Object.assign(new EventTarget(), {
    ownerDocument: document, isConnected: true, getBoundingClientRect: () => bounds,
  }) as unknown as HTMLElement & EventTarget;
  const create = (type: PointerEventType, overrides: Record<string, unknown> = {}) =>
    new Pen(type, overrides);
  const send = (type: PointerEventType, overrides: Record<string, unknown> = {}) =>
    surface.dispatchEvent(create(type, overrides));
  return { surface, create, send };
}

function at(x: number, y = 0.5) {
  return { clientX: bounds.left + x * bounds.width, clientY: bounds.top + y * bounds.height };
}
const sampleX = (x: number) => (bounds.left + x * bounds.width - bounds.left) / bounds.width;
const sampleY = (y: number) => (bounds.top + y * bounds.height - bounds.top) / bounds.height;

const tools = [
  { host: "windows", downButton: 0, contactBit: 1, liftButton: 0, tool: "pen" },
  { host: "linux", downButton: 5, contactBit: 32, liftButton: 5, tool: "eraser" },
] as const;

test("pointermove contact lift with button -1 ends the stroke as up on every supported host", () => {
  for (const tool of tools) {
    const { canvas, ops } = fakeCanvas();
    const { send, surface } = testSurface();
    const inputs: StylusApplicationInput[] = [];
    const session = attachLocalStylus(
      surface, { ...base, host: tool.host }, canvas, (input) => inputs.push(input),
    );
    const ink = session.ink;
    assert.ok(ink);

    send("pointerdown", { ...at(0.2, 0.5), button: tool.downButton,
      buttons: tool.contactBit, pressure: 0.4, tiltX: -12, tiltY: 24 });
    send("pointermove", { ...at(0.4, 0.5), button: -1, buttons: tool.contactBit,
      pressure: 0.7, tiltX: -4, tiltY: 16 });
    assert.equal(ops.length, 2);

    send("pointermove", { ...at(0.5, 0.55), button: -1, buttons: 0,
      pressure: 0.3, tiltX: 8, tiltY: -10 });
    const state = session.host.read();
    assert.equal(state.last?.phase, "up");
    if (!state.last || state.last.phase !== "up") throw new Error("Expected up");
    const upSample = {
      x: sampleX(0.5), y: sampleY(0.55), pressure: 0, tiltX: 8, tiltY: -10,
      buttons: 0, contact: false,
    };
    assert.deepEqual(state.last.sample, upSample);
    assert.equal(state.activeGesture, null);
    assert.equal(state.cursor, null);
    assert.deepEqual(inputs.at(-1),
      { gesture: 1, phase: "up", tool: tool.tool, sample: upSample });
    assert.equal(ops.length, 2);
    assert.deepEqual([ink.read().activeGesture, ink.read().lastReason], [null, null]);
    assert.equal(ink.read().revision, state.revision);

    // The lift released the pointer: the same pointerId can start a fresh stroke.
    send("pointerdown", { ...at(0.3, 0.3), button: tool.downButton, buttons: tool.contactBit,
      pressure: 0.5, tiltX: 0, tiltY: 0 });
    assert.equal(session.host.read().activeGesture, 2);
    assert.equal(session.host.read().last?.phase, "down");
    assert.equal(ops.length, 3);
    assert.equal(ink.read().activeGesture, 2);
    send("pointerup", { ...at(0.3, 0.3), button: tool.liftButton, buttons: 0,
      pressure: 0, tiltX: 0, tiltY: 0 });
    assert.equal(session.host.read().last?.phase, "up");
    assert.equal(ops.length, 3);
    session.dispose();
  }
});

test("button -1 lift with barrel held completes the stroke and claims the barrel edge", () => {
  const { canvas, ops } = fakeCanvas();
  const { send, surface } = testSurface();
  const inputs: StylusApplicationInput[] = [];
  const session = attachLocalStylus(surface, base, canvas, (input) => inputs.push(input));
  const ink = session.ink;
  assert.ok(ink);

  send("pointerdown", { ...at(0.2, 0.4), button: 0, buttons: 1, pressure: 0.5 });
  send("pointermove", { ...at(0.3, 0.4), button: 2, buttons: 3, pressure: 0.6 });
  send("pointermove", { ...at(0.35, 0.45), button: -1, buttons: 2, pressure: 0.2,
    tiltX: 5, tiltY: -5 });
  const ended = session.host.read();
  assert.equal(ended.last?.phase, "up");
  if (!ended.last || ended.last.phase !== "up") throw new Error("Expected up");
  const upSample = {
    x: sampleX(0.35), y: sampleY(0.45), pressure: 0, tiltX: 5, tiltY: -5,
    buttons: 2, contact: false,
  };
  assert.deepEqual(ended.last.sample, upSample);
  assert.equal(ended.activeGesture, null);
  assert.deepEqual(inputs.at(-1), { gesture: 1, phase: "up", tool: "pen", sample: upSample });
  assert.equal(ops.length, 2);
  const revision = ended.revision;

  // The barrel is still pressed: later moves and its release are claimed silently.
  send("pointermove", { ...at(0.5, 0.5), button: -1, buttons: 2, pressure: 0 });
  send("pointerup", { ...at(0.5, 0.5), button: 2, buttons: 0, pressure: 0 });
  assert.equal(session.host.read().revision, revision);
  assert.equal(ops.length, 2);

  send("pointerdown", { ...at(0.6, 0.6), button: 0, buttons: 1, pressure: 0.7 });
  assert.equal(session.host.read().last?.phase, "down");
  assert.equal(session.host.read().activeGesture, 2);
  assert.equal(ops.length, 3);
  session.dispose();
});

test("a stale queued hover move cannot end a newer stroke and cancel keeps its reason", () => {
  const { canvas, ops } = fakeCanvas();
  const { create, send, surface } = testSurface();
  const session = attachLocalStylus(surface, base, canvas);
  const ink = session.ink;
  assert.ok(ink);

  send("pointerdown", { ...at(0.2, 0.5), button: 0, buttons: 1, pressure: 0.4 });
  const stale = create("pointermove", { ...at(0.25, 0.5), button: -1, buttons: 0,
    pressure: 0 });
  send("pointermove", { ...at(0.4, 0.5), button: -1, buttons: 1, pressure: 0.6 });
  surface.dispatchEvent(stale);
  let state = session.host.read();
  assert.equal(state.last?.phase, "move");
  assert.equal(state.activeGesture, 1);
  assert.equal(ops.length, 2);

  send("pointermove", { ...at(0.5, 0.5), button: -1, buttons: 0, pressure: 0.2 });
  state = session.host.read();
  assert.equal(state.last?.phase, "up");
  assert.equal(state.activeGesture, null);
  assert.equal(ops.length, 2);
  assert.deepEqual([ink.read().activeGesture, ink.read().lastReason], [null, null]);

  send("pointerdown", { ...at(0.4, 0.4), button: 0, buttons: 1, pressure: 0.5 });
  send("pointercancel", { ...at(0.4, 0.4), button: -1, buttons: 0 });
  state = session.host.read();
  assert.equal(state.last?.phase, "cancel");
  assert.equal(state.last?.phase === "cancel" ? state.last.reason : null, "pointer-cancel");
  assert.deepEqual([ink.read().activeGesture, ink.read().lastReason], [null, "pointer-cancel"]);
  session.dispose();
});
