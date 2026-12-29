import assert from "node:assert/strict";
import { test } from "node:test";
import { FrameRateBoundary } from "../src/lib/frame-rate-boundary.ts";

test("delayed and mixed intervals cannot consume a boundary or replace newer Metal data", async () => {
  const boundary = new FrameRateBoundary();
  const pending = boundary.change(async () => 100);
  assert.equal(boundary.accepts(101), false);
  assert.equal(boundary.acceptPresentation(101), false);
  await pending;
  for (const start of [10, 90, 100, undefined, NaN, 101.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(boundary.accepts(start), false);
    assert.equal(boundary.acceptPresentation(start), false);
  }
  assert.equal(boundary.accepts(101), true);
  assert.equal(boundary.acceptPresentation(120), true);
  for (const start of [90, 100, 110, 120, undefined]) {
    assert.equal(boundary.acceptPresentation(start), false);
  }
  assert.equal(boundary.acceptPresentation(121), true);
  assert.equal(boundary.accepts(null), false);
});

test("only the newest in-flight fence can reopen measurement", async () => {
  const boundary = new FrameRateBoundary();
  let resolveOld!: (value: number) => void;
  const old = boundary.change(() => new Promise<number>(resolve => { resolveOld = resolve; }));
  await Promise.resolve();
  await boundary.change(async () => 200);
  resolveOld(100);
  await old;
  assert.equal(boundary.accepts(150), false);
  assert.equal(boundary.accepts(201), true);

  const prior = boundary.change(() => new Promise<number>(resolve => { resolveOld = resolve; }));
  await Promise.resolve();
  const failed = boundary.change(async () => { throw new Error("unsupported"); });
  resolveOld(250);
  await Promise.all([prior, failed]);
  assert.equal(boundary.accepts(300), false);
  assert.equal(boundary.acceptPresentation(300), false);
  await boundary.change(async () => 300);
  assert.equal(boundary.accepts(301), true);
});

test("invalid clock replies fail closed and synchronous changes share the final request", async () => {
  const boundary = new FrameRateBoundary();
  for (const stamp of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await boundary.change(async () => stamp);
    assert.equal(boundary.accepts(10), false);
  }
  let calls = 0;
  const request = async () => { calls++; return 0; };
  await Promise.all([boundary.change(request), boundary.change(request)]);
  assert.equal(calls, 1);
  assert.equal(boundary.accepts(0), false);
  assert.equal(boundary.accepts(1), true);
});
