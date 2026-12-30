import { loadLocalStylus } from "../../src/modules/stylus-entry.ts";

const entry = await loadLocalStylus();
if (entry && location.origin === "http://stylus-application.test") {
  globalThis.checkStylusApplication = async () => {
    const surface = document.querySelector("#surface");
    const outside = document.querySelector("#outside");
    const canvas = document.querySelector("#drawing");
    const context = canvas.getContext("2d");
    const received = [];
    const bubbled = [];
    let previous = null;

    function draw(input) {
      received.push(input);
      if (input.phase === "up" || input.phase === "cancel") {
        previous = null;
        return;
      }
      const { x, y, pressure } = input.sample;
      const point = [x * canvas.width, y * canvas.height];
      context.globalCompositeOperation = input.tool === "eraser" ? "destination-out" : "source-over";
      context.lineWidth = 2 + 14 * pressure;
      context.lineCap = "round";
      context.beginPath();
      context.moveTo(...(previous ?? point));
      context.lineTo(...point);
      context.stroke();
      previous = point;
    }

    const base = {
      compiled: true, runtimeEnabled: true, surfaceApproved: true,
      pointerEventsSupported: true, deviceSupported: true, connection: {}, device: {},
      host: "linux", policyAllowed: true, entitled: true, moduleNegotiated: true,
    };
    let gate = { ...base, policyAllowed: false };
    const session = entry.attachLocalStylus(surface, gate, undefined, draw);
    const types = ["pointerdown", "pointermove", "pointerup", "pointercancel"];
    for (const type of types) {
      window.addEventListener(type, (event) => bubbled.push(event), { passive: true });
    }

    const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
    function equal(actual, expected) {
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw new Error(JSON.stringify({ actual, expected }));
      }
    }
    async function update(change) {
      gate = { ...gate, ...change };
      session.updateGate(gate);
      await tick();
    }
    function send(phase, x, y, { id = 11, pressure = 0.5, tiltX = 0, tiltY = 0,
      eraser = false, pointerType = "pen", target = surface } = {}) {
      const rect = surface.getBoundingClientRect();
      const event = new PointerEvent("pointer" + phase, {
        bubbles: true, cancelable: true, pointerType, pointerId: id,
        button: phase === "down" ? (eraser ? 5 : 0) : -1,
        buttons: phase === "up" ? 0 : (eraser ? 32 : 1),
        clientX: rect.left + x, clientY: rect.top + y, pressure, tiltX, tiltY,
      });
      equal(event.isTrusted, false);
      target.dispatchEvent(event);
      return event;
    }
    function alpha(x, y) {
      return context.getImageData(x, y, 1, 1).data[3];
    }
    function pixels() {
      return context.getImageData(0, 0, canvas.width, canvas.height).data;
    }
    function unchanged(before) {
      equal(pixels().every((value, index) => value === before[index]), true);
    }

    const empty = pixels();
    send("down", 15, 25);
    equal(received.length, 0);
    unchanged(empty);
    await update(base);
    send("down", 15, 25, { target: outside });
    send("down", 15, 25, { pointerType: "mouse" });
    send("down", 110, 25);
    send("move", 15, 25);
    equal(received.length, 0);
    unchanged(empty);
    bubbled.length = 0;

    const pressures = [0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875, 1];
    for (const [i, pressure] of pressures.entries()) {
      const phase = i === 0 ? "down" : "move";
      const x = 10 + i * 10;
      const tiltX = -40 + i * 9;
      const tiltY = 30 - i * 7;
      send(phase, x, 25, { pressure, tiltX, tiltY });
      equal(received[i], {
        gesture: 1, phase, tool: "pen",
        sample: { x: x / 100, y: 25 / 80, pressure: pressure ** 2,
          tiltX, tiltY, buttons: 1, contact: true },
      });
    }
    const beforeUp = pixels();
    send("up", 90, 25);
    equal(received[8], { gesture: 1, phase: "up", tool: "pen",
      sample: { x: 0.9, y: 25 / 80, pressure: 0, tiltX: 0, tiltY: 0, buttons: 0, contact: false } });
    unchanged(beforeUp);
    equal(previous, null);
    equal(bubbled.length, 0);
    equal(alpha(20, 29), 0);
    equal(alpha(75, 29), 255);
    equal(alpha(75, 25), 255);

    send("down", 75, 12, { eraser: true, pressure: 1 });
    send("move", 75, 38, { eraser: true, pressure: 1, tiltX: 25, tiltY: -15 });
    send("up", 75, 38, { eraser: true });
    equal(received.slice(9).map(({ phase, tool }) => [phase, tool]),
      [["down", "eraser"], ["move", "eraser"], ["up", "eraser"]]);
    equal(received[10].sample, { x: 0.75, y: 38 / 80, pressure: 1,
      tiltX: 25, tiltY: -15, buttons: 32, contact: true });
    equal(alpha(75, 25), 0);
    equal(alpha(45, 25), 255);
    equal(previous, null);
    equal(bubbled.length, 0);

    const transitions = [
      [{ policyAllowed: false }, "policy-withdrawn"],
      [{ device: {} }, "connection-changed"],
      [{ connection: {} }, "connection-changed"],
    ];
    for (const [change, reason] of transitions) {
      send("down", 15, 55);
      send("move", 25, 55);
      const last = received.at(-1);
      equal(last.phase, "move");
      const before = pixels();
      const count = received.length;
      await update(change);
      equal(received.length, count + 1);
      equal(received.at(-1), { gesture: last.gesture, phase: "cancel", reason });
      equal(previous, null);
      send("move", 40, 55);
      send("up", 45, 55);
      send("move", 50, 55);
      if (reason === "policy-withdrawn") send("down", 50, 55, { id: 22 });
      equal(received.length, count + 1);
      unchanged(before);
      await update({ policyAllowed: true });
    }
    send("down", 55, 72, { id: 19, pressure: 1 });
    send("move", 70, 72, { id: 19, pressure: 1 });
    send("up", 70, 72, { id: 19 });
    equal(received.slice(-3).map(({ phase }) => phase), ["down", "move", "up"]);
    equal(alpha(65, 72), 255);

    send("down", 15, 60, { id: 20 });
    const closing = received.at(-1);
    equal(closing.phase, "down");
    const count = received.length;
    const beforeDispose = pixels();
    session.dispose();
    equal(received.at(-1), { gesture: closing.gesture, phase: "cancel", reason: "disposed" });
    send("move", 30, 60, { id: 20 });
    send("up", 30, 60, { id: 20 });
    send("down", 15, 60, { id: 20 });
    const outsideEvent = send("down", 15, 60, { target: outside, id: 21 });
    equal(bubbled.at(-1) === outsideEvent && !outsideEvent.defaultPrevented, true);
    equal(received.length, count + 1);
    unchanged(beforeDispose);
    return "stylus application checked";
  };
}
