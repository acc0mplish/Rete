import assert from "node:assert/strict";
import { test } from "node:test";
import { CursorEcho } from "../src/lib/cursor-echo.ts";

const absolute = { surface: "a", mode: "absolute", clicking: false, dragging: false } as const;

function movingCursor() {
  const echo = new CursorEcho();
  echo.setEnabled(true);
  echo.setContext(absolute);
  echo.receive({ surface: "a", capturedMs: 0, x: 0, y: 0 });
  echo.receive({ surface: "a", capturedMs: 10, x: 10, y: 0 });
  return echo;
}

function assertBaseline(echo: CursorEcho, now: number, x: number) {
  const position = { x, y: 0 };
  assert.deepEqual(echo.display(now), { received: position, displayed: position, predicted: false });
}

test("prediction defaults off and requires literal true", () => {
  const echo = new CursorEcho();
  echo.setContext(absolute);
  echo.receive({ surface: "a", capturedMs: 0, x: 0, y: 0 });
  echo.receive({ surface: "a", capturedMs: 10, x: 10, y: 0 });
  assertBaseline(echo, 15, 10);

  echo.setEnabled(1 as unknown as boolean);
  echo.receive({ surface: "a", capturedMs: 20, x: 20, y: 0 });
  echo.receive({ surface: "a", capturedMs: 30, x: 30, y: 0 });
  assertBaseline(echo, 35, 30);
});

test("toggles preserve received position and require two fresh samples to predict again", () => {
  const echo = movingCursor();
  echo.setEnabled(true);
  assert.equal(echo.display(15)?.predicted, true);

  echo.setEnabled(false);
  assertBaseline(echo, 15, 10);
  echo.receive({ surface: "a", capturedMs: 20, x: 20, y: 0 });
  echo.setEnabled(false);
  assertBaseline(echo, 25, 20);

  echo.setEnabled(true);
  assertBaseline(echo, 25, 20);
  echo.receive({ surface: "a", capturedMs: 30, x: 30, y: 0 });
  assertBaseline(echo, 35, 30);
  echo.setEnabled(true);
  echo.receive({ surface: "a", capturedMs: 40, x: 40, y: 0 });
  assert.deepEqual(echo.display(45), {
    received: { x: 40, y: 0 }, displayed: { x: 45, y: 0 }, predicted: true,
  });
});

test("display extrapolates independently of received position and caps time and distance", () => {
  const echo = movingCursor();
  assert.deepEqual(echo.display(25), {
    received: { x: 10, y: 0 }, displayed: { x: 25, y: 0 }, predicted: true,
  });
  assert.deepEqual(echo.display(70)?.displayed, { x: 50, y: 0 });
  echo.receive({ surface: "a", capturedMs: 20, x: 70, y: 80 });
  assert.deepEqual(echo.display(60)?.displayed, { x: 94, y: 112 });
});

test("blocked contexts display received updates and require two fresh samples on resume", () => {
  for (const blocked of [
    { ...absolute, mode: "relative" },
    { ...absolute, mode: "game" },
    { ...absolute, clicking: true },
    { ...absolute, dragging: true },
  ] as const) {
    const echo = movingCursor();
    echo.setContext(blocked);
    assertBaseline(echo, 15, 10);
    echo.receive({ surface: "a", capturedMs: 20, x: 20, y: 0 });
    assertBaseline(echo, 25, 20);
    echo.setContext(absolute);
    echo.receive({ surface: "a", capturedMs: 30, x: 30, y: 0 });
    assertBaseline(echo, 35, 30);
    echo.receive({ surface: "a", capturedMs: 40, x: 40, y: 0 });
    assert.equal(echo.display(45)?.predicted, true);
  }
});

test("screen change discards history and ignores samples for the old screen", () => {
  const echo = movingCursor();
  echo.setContext({ ...absolute, surface: "b" });
  echo.receive({ surface: "a", capturedMs: 20, x: 20, y: 0 });
  assert.equal(echo.display(25), undefined);
  echo.receive({ surface: "b", capturedMs: 20, x: 50, y: 0 });
  assertBaseline(echo, 25, 50);
  echo.receive({ surface: "b", capturedMs: 30, x: 60, y: 0 });
  assert.equal(echo.display(35)?.predicted, true);
});

test("expired, future, invalid, or stationary data does not drive prediction", () => {
  const echo = movingCursor();
  assertBaseline(echo, 9, 10);
  assertBaseline(echo, 110, 10);
  echo.receive({ surface: "a", capturedMs: 9, x: 99, y: 0 });
  echo.receive({ surface: "a", capturedMs: 11, x: Number.NaN, y: 0 });
  assert.equal(echo.display(15)?.received.x, 10);
  echo.receive({ surface: "a", capturedMs: 110, x: 50, y: 0 });
  assertBaseline(echo, 115, 50);
  echo.receive({ surface: "a", capturedMs: 120, x: 50, y: 0 });
  assertBaseline(echo, 125, 50);
});

function truthX(ms: number): number {
  if (ms < 150) return ms;
  return 300 - Math.min(ms, 300);
}

function metrics(errors: number[]) {
  return {
    count: errors.length,
    meanPx: errors.reduce((sum, error) => sum + error, 0) / errors.length,
    rmsPx: Math.sqrt(errors.reduce((sum, error) => sum + error ** 2, 0) / errors.length),
    maxPx: Math.max(...errors),
  };
}

test("synthetic delayed trace reports baseline and prediction error by phase", (t) => {
  const echo = new CursorEcho();
  echo.setEnabled(true);
  echo.setContext(absolute);
  const delays = [30, 40, 50];
  const packets = Array.from({ length: 37 }, (_, index) => {
    const capturedMs = index * 10;
    return {
      arrivalMs: capturedMs + delays[index % delays.length],
      sample: { surface: "a", capturedMs, x: truthX(capturedMs), y: 0 },
    };
  }).sort((a, b) => a.arrivalMs - b.arrivalMs);
  const errors = {
    steady: { baseline: [] as number[], prediction: [] as number[] },
    reversal: { baseline: [] as number[], prediction: [] as number[] },
    stop: { baseline: [] as number[], prediction: [] as number[] },
  };

  let next = 0;
  for (let now = 70; now <= 410; now += 10) {
    while (next < packets.length && packets[next].arrivalMs <= now) {
      echo.receive(packets[next++].sample);
    }
    const display = echo.display(now);
    assert.ok(display);
    const phase = now < 150 ? errors.steady : now < 300 ? errors.reversal : errors.stop;
    const truth = truthX(now);
    phase.baseline.push(Math.abs(display.received.x - truth));
    phase.prediction.push(Math.abs(display.displayed.x - truth));
  }

  for (const [phase, samples] of Object.entries(errors)) {
    t.diagnostic(JSON.stringify({
      phase, baseline: metrics(samples.baseline), prediction: metrics(samples.prediction),
    }));
  }
  assert.deepEqual(errors.steady.baseline, [40, 40, 30, 40, 40, 30, 40, 40]);
  assert.deepEqual(errors.steady.prediction, Array(8).fill(0));
  assert.ok(metrics(errors.reversal.prediction).maxPx > metrics(errors.reversal.baseline).maxPx);
  assert.ok(metrics(errors.stop.prediction).maxPx > metrics(errors.stop.baseline).maxPx);
  assert.equal(errors.stop.prediction.at(-1), 0);
});
