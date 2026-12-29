import assert from "node:assert/strict";
import { test } from "node:test";
import { createTerminalViewer } from "../src/modules/entries/terminal-viewer.ts";
import { createTerminalSurface } from "../src/lib/terminal-surface.ts";
import type { TerminalCapabilities, TerminalEligibility } from "../src/lib/terminal-surface.ts";
import { createTerminalViewport } from "../src/lib/terminal-viewport.ts";
import type { TerminalPoint } from "../src/lib/terminal-viewport.ts";

const frame = { width: 2, height: 1, pixels: Uint8Array.of(255, 0, 0, 0, 0, 255) };
const view = createTerminalViewport(frame, { width: 4, height: 2 }, 2);
const inputView = createTerminalViewport({ width: 4, height: 2 }, { width: 8, height: 4 });
const access: TerminalEligibility = {
  featureEnabled: true,
  policyAllowed: true,
  tier: "free",
  senderCapable: true,
  receiverCapable: true,
  userApproved: true,
};
const capabilities: TerminalCapabilities = {
  outputIsTty: true,
  route: "direct",
  kittyConfirmed: true,
  sixelConfirmed: false,
};

function viewer(state: () => { access: TerminalEligibility; capabilities: TerminalCapabilities }) {
  const graphics: string[] = [];
  const inputs: TerminalPoint[] = [];
  const instance = createTerminalViewer({
    readState: state,
    writeGraphics: (value) => graphics.push(value),
    writeInput: (point) => inputs.push(point),
  });
  return { instance, graphics, inputs };
}

test("attach requires runtime, policy, free tier, approval and both-end capabilities", () => {
  const allowed = viewer(() => ({ access, capabilities }));
  assert.deepEqual(allowed.instance.attach(), { ok: true, protocol: "kitty" });
  for (const key of [
    "featureEnabled", "policyAllowed", "senderCapable", "receiverCapable", "userApproved",
  ] as const) {
    const denied = { ...access, [key]: false };
    const { instance } = viewer(() => ({ access: denied, capabilities }));
    const result = instance.attach();
    assert.equal(result.ok, false, key);
    if (!result.ok) assert.equal(result.reason, "not-eligible", key);
  }
  const otherTier: TerminalEligibility = { ...access, tier: "other" };
  const { instance } = viewer(() => ({ access: otherTier, capabilities }));
  const result = instance.attach();
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "not-eligible");
});

test("capabilities gate attach, render and input without writing graphics or pointers", () => {
  const cases: TerminalCapabilities[] = [
    { ...capabilities, outputIsTty: false },
    { ...capabilities, kittyConfirmed: false },
    { ...capabilities, route: "unknown" },
    { ...capabilities, route: "multiplexed" },
  ];
  for (const caps of cases) {
    const { instance, graphics, inputs } = viewer(() => ({ access, capabilities: caps }));
    const expected = caps.route === "multiplexed" ? "multiplexed" : "unsupported";
    for (const result of [
      instance.attach(),
      instance.render(frame),
      instance.input(inputView, { x: 4, y: 2 }),
    ]) {
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.reason, expected);
        assert.doesNotMatch(result.message, /\x1b/);
      }
    }
    assert.deepEqual(graphics, []);
    assert.deepEqual(inputs, []);
  }
  const sixelOnly = viewer(() => ({
    access,
    capabilities: { ...capabilities, kittyConfirmed: false, sixelConfirmed: true },
  }));
  assert.deepEqual(sixelOnly.instance.attach(), { ok: true, protocol: "sixel" });
});

test("every render and input rechecks live state, and revocation is permanent", () => {
  let current: TerminalEligibility = access;
  const { instance, graphics, inputs } = viewer(() => ({ access: current, capabilities }));
  assert.equal(instance.attach().ok, true);
  assert.deepEqual(instance.render(frame), { ok: true, protocol: "kitty" });
  assert.deepEqual(instance.viewport({ width: 4, height: 2 }, { width: 8, height: 4 }), inputView);
  assert.deepEqual(instance.input(inputView, { x: 4, y: 2 }), { ok: true, point: { x: 2, y: 1 } });

  for (const key of [
    "featureEnabled", "policyAllowed", "senderCapable", "receiverCapable", "userApproved",
  ] as const) {
    current = { ...access, [key]: false };
    for (const result of [instance.render(frame), instance.input(inputView, { x: 4, y: 2 })]) {
      assert.equal(result.ok, false, key);
      if (!result.ok) assert.equal(result.reason, "not-eligible", key);
    }
  }
  current = { ...access, tier: "other" };
  assert.equal(instance.attach().ok, false);
  assert.equal(instance.render(frame).ok, false);
  assert.equal(instance.input(inputView, { x: 4, y: 2 }).ok, false);
  assert.equal(graphics.length, 1);
  assert.deepEqual(inputs, [{ x: 2, y: 1 }]);

  instance.revoke();
  current = access;
  for (const result of [
    instance.attach(),
    instance.render(frame),
    instance.input(inputView, { x: 4, y: 2 }),
  ]) {
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "revoked");
  }
  assert.equal(graphics.length, 1);
  assert.equal(inputs.length, 1);
});

test("input rejects points outside the viewport and writes only authorized coordinates", () => {
  const graphics: string[] = [];
  const inputs: TerminalPoint[] = [];
  const surface = createTerminalSurface(() => ({ access, capabilities }), (value) => graphics.push(value));
  assert.deepEqual(surface.input(inputView, { x: 0, y: 0 }), { ok: true, point: { x: 0, y: 0 } });
  for (const point of [{ x: 8, y: 0 }, { x: 0, y: 4 }, { x: -1, y: 0 }, { x: 0.5, y: 0 }]) {
    const result = surface.input(inputView, point);
    if (point.x === 0.5) {
      assert.deepEqual(result, { ok: true, point: { x: 0.25, y: 0 } });
    } else {
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.reason, "invalid-input");
    }
  }
  const denied = createTerminalSurface(
    () => ({ access: { ...access, userApproved: false }, capabilities }),
    (value) => graphics.push(value),
  );
  const result = denied.input(inputView, { x: 4, y: 2 });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, "not-eligible");
  assert.deepEqual(graphics, []);
  assert.deepEqual(inputs, []);
});

test("authorized viewer input forwards mapped source coordinates to its sink", () => {
  const { instance, inputs } = viewer(() => ({ access, capabilities }));
  assert.deepEqual(instance.input(inputView, { x: 6, y: 3 }), { ok: true, point: { x: 3, y: 1.5 } });
  assert.deepEqual(inputs, [{ x: 3, y: 1.5 }]);
});

test("mapping cannot send private coordinates after reentrant policy loss or revoke", () => {
  for (const reason of ["revoked", "not-eligible"]) {
    let current = access;
    const { instance, inputs } = viewer(() => ({ access: current, capabilities }));
    const result = instance.input(inputView, {
      get x() {
        if (reason === "revoked") instance.revoke();
        else current = { ...access, policyAllowed: false };
        return 4;
      },
      y: 2,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, reason);
    assert.equal("point" in result, false);
    assert.deepEqual(inputs, []);
  }
});

test("sink getter cannot revoke and still receive a point", () => {
  const instance = createTerminalViewer({
    readState: () => ({ access, capabilities }),
    writeGraphics: () => assert.fail(),
    get writeInput() {
      instance.revoke();
      return () => assert.fail("revoked input leaked");
    },
  });
  assert.equal(instance.input(inputView, { x: 4, y: 2 }).ok, false);
});
