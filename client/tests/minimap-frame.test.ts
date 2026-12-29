import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createMinimapFrameCapability, mountMinimapFrame, type MinimapFrameCapability,
} from "../src/lib/minimap-frame.ts";

function setup() {
  const draws: unknown[][] = [];
  let revoke: () => void = () => {};
  let mutate: (records: MutationRecord[]) => void = () => {};
  let allowed = true;
  let releases = 0;
  class SyntheticCanvas {
    parentNode: unknown = null;
    width = 1920;
    height = 1080;
  }
  const events = { addEventListener() {}, removeEventListener() {} };
  const doc = {
    ...events, hidden: false, parentNode: null,
    defaultView: {
      ...events,
      HTMLCanvasElement: SyntheticCanvas,
      MutationObserver: class {
        constructor(callback: typeof mutate) { mutate = callback; }
        observe() {}
        disconnect() {}
        takeRecords() { return []; }
      },
    },
  };
  const host = { isConnected: true, parentNode: doc };
  const screen = {
    ownerDocument: doc, parentElement: host, parentNode: host,
    contains: (node: unknown): boolean => node === canvas && canvas.parentNode === screen,
  };
  const canvas = new SyntheticCanvas();
  canvas.parentNode = screen;
  const target = {
    ownerDocument: doc, parentNode: host, isConnected: true,
    hidden: true, width: 0, height: 0,
    getContext: () => ({ drawImage: (...args: unknown[]) => draws.push(args) }),
  };
  const inputs = {
    sessionId: "synthetic",
    screen: screen as unknown as HTMLDivElement,
    canvas: canvas as unknown as HTMLCanvasElement,
    isAuthorized: () => allowed,
    subscribeRevocation(callback: () => void) {
      revoke = callback;
      return () => { releases++; };
    },
  };
  const capability = createMinimapFrameCapability(inputs);
  return {
    inputs, draws, canvas, target, revoke: () => revoke(),
    deny: () => { allowed = false; },
    releases: () => releases,
    removeSurface: () => {
      canvas.parentNode = null;
      mutate([{ removedNodes: [canvas] } as unknown as MutationRecord]);
    },
    mount: (grant = capability, sessionId = inputs.sessionId, mountedScreen = inputs.screen) =>
      mountMinimapFrame(target as unknown as HTMLCanvasElement, host as unknown as HTMLDivElement,
        mountedScreen, sessionId, grant),
  };
}

test("missing, foreign and denied grants leave zero pixels", () => {
  const f = setup();
  f.mount({} as MinimapFrameCapability);
  f.mount(undefined, "other");
  f.mount(undefined, "synthetic", { contains: () => false } as unknown as HTMLDivElement);
  f.deny();
  f.mount();
  assert.equal(f.target.hidden, true);
  assert.deepEqual(f.draws, []);
});

test("only the named canvas is scaled, then cleared synchronously on withdrawal", () => {
  const f = setup();
  const cleanup = f.mount();
  assert.deepEqual(f.draws, [[f.canvas, 0, 0, 144, 81]]);
  assert.equal(f.target.hidden, false);
  f.revoke();
  assert.deepEqual([f.target.hidden, f.target.width, f.target.height], [true, 0, 0]);
  cleanup();
  f.mount();
  assert.equal(f.draws.length, 1);
  assert.equal(f.releases(), 1);
});

test("surface removal clears the overview and releases the grant", () => {
  const f = setup();
  f.mount();
  f.removeSurface();
  assert.deepEqual([f.target.hidden, f.target.width, f.target.height], [true, 0, 0]);
  assert.equal(f.releases(), 1);
});

test("synchronous withdrawal and provider failure cannot display pixels", () => {
  const f = setup();
  f.mount(createMinimapFrameCapability({
    ...f.inputs,
    subscribeRevocation(revoke) {
      const release = f.inputs.subscribeRevocation(revoke);
      revoke();
      return release;
    },
  }));
  f.mount(createMinimapFrameCapability({
    ...f.inputs,
    subscribeRevocation() { throw new Error("Authority unavailable"); },
  }));
  assert.equal(f.releases(), 1);
  assert.equal(f.target.hidden, true);
  assert.deepEqual(f.draws, []);
});

test("live authority is rechecked after the subscription", () => {
  const f = setup();
  f.mount(createMinimapFrameCapability({
    ...f.inputs,
    subscribeRevocation(revoke) {
      f.deny();
      return f.inputs.subscribeRevocation(revoke);
    },
  }));
  assert.equal(f.releases(), 1);
  assert.equal(f.target.hidden, true);
  assert.deepEqual(f.draws, []);
});
