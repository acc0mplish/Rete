import { loadLocalStylus } from "../../src/modules/stylus-entry.ts";

const entry = await loadLocalStylus();
if (entry && location.origin === "http://stylus-ink.test") {
  globalThis.checkStylusInk = async () => {
    const surface = document.querySelector("#surface");
    const canvas = document.querySelector("#ink");
    const context = canvas.getContext("2d");
    const base = {
      compiled: true, runtimeEnabled: true, surfaceApproved: true,
      pointerEventsSupported: true, deviceSupported: true, connection: {}, device: {},
      host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
    };
    let gate = base;
    const session = entry.attachLocalStylus(surface, base, canvas);
    const ink = session.ink;
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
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
    function pointer(type, px, py, { pressure = 0.5, tiltX = 0, tiltY = 0,
      tool = "pen", pointerId = 11 } = {}) {
      const rect = surface.getBoundingClientRect();
      const contact = type !== "pointerup";
      return new PointerEvent(type, {
        bubbles: true, cancelable: true, pointerType: "pen", pointerId,
        button: type === "pointerdown" ? (tool === "eraser" ? 5 : 0) : -1,
        buttons: contact ? (tool === "eraser" ? 32 : 1) : 0,
        clientX: rect.left + (px / canvas.width) * rect.width,
        clientY: rect.top + (py / canvas.height) * rect.height,
        pressure: contact ? pressure : 0, tiltX, tiltY,
      });
    }
    function send(type, px, py, options) {
      const event = pointer(type, px, py, options);
      if (event.isTrusted) throw new Error("Synthetic pointer event was trusted");
      surface.dispatchEvent(event);
    }
    function stroke(from, to, pressure, options = {}) {
      send("pointerdown", from[0], from[1], { ...options, pressure });
      for (let step = 1; step <= 8; step++) {
        const ratio = step / 8;
        send("pointermove", from[0] + (to[0] - from[0]) * ratio,
          from[1] + (to[1] - from[1]) * ratio, { ...options, pressure });
      }
      send("pointerup", to[0], to[1], options);
    }
    function column(x, top, bottom) {
      const data = context.getImageData(x, top, 1, bottom - top).data;
      let count = 0;
      for (let index = 3; index < data.length; index += 4) {
        if (data[index] > 0) count++;
      }
      return count;
    }
    function alphaAt(x, y) {
      return context.getImageData(x, y, 1, 1).data[3];
    }
    function digest() {
      const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
      let hash = 2166136261;
      for (let index = 0; index < data.length; index++) {
        hash ^= data[index];
        hash = Math.imul(hash, 16777619);
      }
      return hash >>> 0;
    }

    send("pointerdown", 40, 30, { pressure: 0.5, tiltX: -30, tiltY: 45 });
    for (let x = 48; x <= 120; x += 8) {
      send("pointermove", x, 30, { pressure: 0.5, tiltX: -30, tiltY: 45 });
    }
    const sampled = session.host.read();
    equal(sampled.last.phase, "move");
    equal(sampled.last.sample, {
      x: 0.75, y: 0.25, pressure: 0.25, tiltX: -30, tiltY: 45, buttons: 1, contact: true,
    });
    equal(sampled.cursor, { x: 0.75, y: 0.25, tool: "pen", barrel: false });
    send("pointerup", 120, 30, {});
    stroke([40, 90], [120, 90], 1, { tiltX: 12, tiltY: -8 });
    const thin = column(80, 10, 50);
    const thick = column(80, 70, 110);
    if (!(thin >= 2 && thick >= thin + 5)) {
      throw new Error(JSON.stringify({ thin, thick }));
    }

    if (!(alphaAt(80, 90) > 0 && alphaAt(60, 90) > 0)) {
      throw new Error("Pen stroke was not painted before erasure");
    }
    send("pointerdown", 80, 60, { pressure: 1, tool: "eraser" });
    for (let y = 68; y <= 104; y += 6) {
      send("pointermove", 80, y, { pressure: 1, tool: "eraser" });
    }
    const erasing = session.host.read();
    equal(erasing.cursor.tool, "eraser");
    equal(erasing.cursor.x, 0.5);
    send("pointerup", 80, 105, { tool: "eraser" });
    equal(alphaAt(80, 90), 0);
    if (!(alphaAt(60, 90) > 0)) {
      throw new Error("Eraser removed ink outside its path");
    }

    await tick();
    send("pointerdown", 20, 105, { pressure: 0.7 });
    send("pointermove", 32, 105, { pressure: 0.7 });
    const revoked = digest();
    update({ policyAllowed: false });
    equal(session.reason(), "policy-withdrawn");
    equal(ink.read().activeGesture, null);
    equal(ink.read().lastReason, "policy-withdrawn");
    send("pointermove", 44, 105, { pressure: 0.7 });
    send("pointerup", 44, 105, {});
    send("pointerdown", 44, 105, { pressure: 0.7, pointerId: 22 });
    send("pointermove", 60, 105, { pressure: 0.7, pointerId: 22 });
    equal(digest(), revoked);

    await tick();
    equal(update(base), null);
    await tick();
    send("pointerdown", 24, 105, { pressure: 1 });
    send("pointermove", 36, 105, { pressure: 1 });
    const replaced = digest();
    update({ connection: {} });
    equal(session.reason(), null);
    equal(ink.read().activeGesture, null);
    equal(ink.read().lastReason, "connection-changed");
    send("pointermove", 48, 105, { pressure: 1 });
    send("pointerup", 48, 105, {});
    equal(digest(), replaced);
    await tick();
    send("pointerdown", 60, 105, { pressure: 1, pointerId: 23 });
    send("pointermove", 72, 105, { pressure: 1, pointerId: 23 });
    send("pointerup", 72, 105, { pointerId: 23 });
    if (digest() === replaced) {
      throw new Error("Fresh stroke after connection replacement was not drawn");
    }

    await tick();
    const pressures = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
    const tiltX = (index) => -60 + index * 5;
    const tiltY = (index) => 30 - index * 4;
    send("pointerdown", 20, 15, { pressure: pressures[0], tiltX: tiltX(0), tiltY: tiltY(0) });
    let previous = session.host.read().last.sample.pressure;
    equal(previous, Math.fround(pressures[0]) ** 2);
    for (let index = 1; index < pressures.length; index++) {
      send("pointermove", 20 + index * 12, 15, {
        pressure: pressures[index], tiltX: tiltX(index), tiltY: tiltY(index),
      });
      const current = session.host.read();
      const sample = current.last.sample;
      equal(sample.pressure, Math.fround(pressures[index]) ** 2);
      if (!(sample.pressure > previous)) throw new Error("Pressure did not increase");
      previous = sample.pressure;
      equal(sample.tiltX, tiltX(index));
      equal(sample.tiltY, tiltY(index));
      equal(current.cursor, { x: sample.x, y: sample.y, tool: "pen", barrel: false });
    }
    const rampThin = column(22, 0, 25);
    const rampThick = column(126, 0, 25);
    if (!(rampThick > rampThin + 3)) throw new Error(JSON.stringify({ rampThin, rampThick }));
    send("pointerup", 128, 15, {});
    equal(session.host.read().last.phase, "up");
    equal(session.host.read().cursor, null);

    const losses = [
      [{ compiled: false }, "compile-disabled"], [{ runtimeEnabled: false }, "runtime-disabled"],
      [{ surfaceApproved: false }, "surface-unapproved"],
      [{ pointerEventsSupported: false }, "device-unsupported"],
      [{ deviceSupported: false }, "device-unsupported"], [{ device: null }, "device-unsupported"],
      [{ host: "unsupported" }, "host-unsupported"], [{ connection: null }, "session-inactive"],
      [{ policyAllowed: false }, "policy-withdrawn"], [{ entitled: false }, "entitlement-withdrawn"],
      [{ moduleNegotiated: false }, "module-withdrawn"],
    ];
    for (const [change, reason] of losses) {
      await tick();
      send("pointerdown", 40, 15, { pressure: 0.8 });
      send("pointermove", 52, 15, { pressure: 0.9 });
      const frozen = digest();
      update(change);
      equal(ink.read().activeGesture, null);
      equal(ink.read().lastReason, reason);
      send("pointermove", 64, 15, { pressure: 0.95 });
      send("pointerup", 64, 15, {});
      equal(digest(), frozen);
      await tick();
      equal(update(base), null);
      await tick();
    }
    return "stylus ink checked";
  };
}
