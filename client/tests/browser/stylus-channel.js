import { loadLocalStylus } from "../../src/modules/stylus-entry.ts";

const entry = await loadLocalStylus();
if (entry && location.origin === "http://stylus-channel.test") {
  globalThis.checkStylusChannel = async () => {
    const surface = document.querySelector("#surface");
    const base = {
      compiled: true, runtimeEnabled: true, surfaceApproved: true,
      pointerEventsSupported: true, deviceSupported: true, connection: {}, device: {},
      host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
    };
    let gate = base;
    const session = entry.attachLocalStylus(surface, base);
    const read = session.host.read;
    let fallback = 0;
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      document.addEventListener(type, () => fallback++);
    }
    function equal(actual, expected) {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(JSON.stringify({ actual, expected }));
      }
    }
    function update(change) {
      gate = { ...gate, ...change };
      session.updateGate(gate);
      return session.reason();
    }
    function pointer(type, overrides = {}) {
      const { left, top } = surface.getBoundingClientRect();
      return new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: "pen", pointerId: 11,
        button: type === "pointerdown" ? 0 : -1, buttons: type === "pointerup" ? 0 : 1,
        clientX: left + 25, clientY: top + 20, pressure: 0.5, tiltX: -30, tiltY: 45,
        ...overrides,
      });
    }
    const dispatch = (type, overrides, target = surface) => target.dispatchEvent(pointer(type, overrides));
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const phase = () => read().last?.phase;

    for (const [override, reason] of [
      [{ compiled: false }, "compile-disabled"],
      [{ runtimeEnabled: false }, "runtime-disabled"],
      [{ surfaceApproved: false }, "surface-unapproved"],
      [{ pointerEventsSupported: false }, "device-unsupported"],
      [{ deviceSupported: false }, "device-unsupported"],
      [{ device: null }, "device-unsupported"],
      [{ host: "unsupported" }, "host-unsupported"],
      [{ connection: null }, "session-inactive"],
      [{ policyAllowed: false }, "policy-withdrawn"],
      [{ entitled: false }, "entitlement-withdrawn"],
      [{ moduleNegotiated: false }, "module-withdrawn"],
    ]) {
      equal(update(override), reason);
      dispatch("pointerdown");
      dispatch("pointerup");
      equal(read().revision, 0);
      equal(update(base), null);
    }
    dispatch("pointerdown", {}, document.body);
    dispatch("pointerdown", { pointerType: "touch" });
    dispatch("pointerdown", { pointerType: "mouse" });
    equal(read().revision, 0);
    equal(fallback, 25);

    await tick();
    equal(dispatch("pointerdown", { button: 5, buttons: 32 }), false);
    equal(phase(), "down");
    const move = pointer("pointermove", { buttons: 34, pressure: 0.75 });
    surface.dispatchEvent(move);
    surface.dispatchEvent(move);
    equal(read().revision, 2);
    equal(read().cursor, { x: 0.25, y: 0.25, tool: "eraser", barrel: true });
    equal(read().last.sample, {
      x: 0.25, y: 0.25, pressure: 0.5625, tiltX: -30, tiltY: 45, buttons: 34, contact: true,
    });
    dispatch("pointerup");
    equal(phase(), "up");
    equal(read().cursor, null);
    equal(fallback, 25);

    const transitions = [
      [{ policyAllowed: false }, "policy-withdrawn"],
      [{ entitled: false }, "entitlement-withdrawn"],
      [{ moduleNegotiated: false }, "module-withdrawn"],
      [{ deviceSupported: false }, "device-unsupported"],
      [{ runtimeEnabled: false }, "runtime-disabled"],
      [{ device: {} }, "connection-changed"],
      [{ connection: {} }, "connection-changed"],
      [{ host: "linux" }, "connection-changed"],
    ];
    for (const [change, reason] of transitions) {
      await tick();
      dispatch("pointerdown");
      equal(phase(), "down");
      update(change);
      equal(read().last.reason, reason);
      equal(read().activeGesture, null);
      equal(read().cursor, null);
      const canceled = read();
      equal(dispatch("pointermove"), false);
      equal(dispatch("pointermove", {}, document.body), false);
      const beforeMouse = fallback;
      equal(dispatch("pointerdown", { pointerType: "mouse" }), true);
      equal(fallback, beforeMouse + 1);
      const queued = pointer("pointerdown", { pointerId: 22 });
      await tick();
      update(base);
      await tick();
      equal(dispatch("pointerdown"), false);
      equal(dispatch("pointerup", {}, document.body), false);
      surface.dispatchEvent(queued);
      equal(read(), canceled);
      await tick();
      dispatch("pointerdown");
      equal(phase(), "down");
      dispatch("pointercancel");
      equal(read().last.reason, "pointer-cancel");
    }
    await tick();
    dispatch("pointerdown");
    dispatch("lostpointercapture");
    equal(read().last.reason, "capture-lost");
    equal(read().cursor, null);
    equal(dispatch("pointerup", {}, document.body), false);
    await tick();
    dispatch("pointerdown");
    session.dispose();
    equal(read().last.reason, "disposed");
    equal(dispatch("pointerup"), false);
    const beforeMouse = fallback;
    equal(dispatch("pointerdown", { pointerType: "mouse" }), true);
    equal(fallback, beforeMouse + 1);
    return "stylus channel checked";
  };
}
