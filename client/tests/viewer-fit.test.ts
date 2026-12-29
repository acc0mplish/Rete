import assert from "node:assert/strict";
import { test } from "node:test";
import { fitSize } from "../src/lib/fit.ts";
import { ViewerFit, type ViewerFitContext } from "../src/lib/viewer-fit.ts";

const base = (over: Partial<ViewerFitContext> = {}): ViewerFitContext => ({
  sid: 7, connection: 2, display: "\\\\.\\DISPLAY1",
  width: 800, height: 600, dpr: 1.5,
  sourceWidth: 1920, sourceHeight: 1080, scale: 1,
  mode: "fit", zoom: 1.25,
  frameWidth: 1920, frameHeight: 1080, revision: 4,
  ...over,
});

function prepared(over: Partial<ViewerFitContext> = {}) {
  const ctx = base(over);
  const fit = new ViewerFit();
  assert.equal(fit.state, "idle");
  assert.equal(fit.ticket, null);
  const plan = fit.plan(ctx);
  assert.ok(plan, "expected a valid plan");
  return { fit, ctx, plan };
}

test("1920x1080 frame in 800x600 CSS at 1.5 DPR plans 1200x675 at 63%", () => {
  const { plan } = prepared();
  assert.deepEqual(plan, { width: 1200, height: 675, percent: 63, sourceWidth: 1920, sourceHeight: 1080, scale: 1 });
});

test("portrait and source/frame differences use the decoded frame and fitSize", () => {
  const portrait = prepared({ sourceWidth: 1080, sourceHeight: 1920, frameWidth: 1080, frameHeight: 1920, scale: 1.5 });
  const p = fitSize(1080, 1920, 1200, 900);
  assert.deepEqual(portrait.plan, { width: p.w, height: p.h, percent: Math.round((p.w / 1080) * 100), sourceWidth: 1080, sourceHeight: 1920, scale: 1.5 });
  assert.deepEqual([portrait.plan.width, portrait.plan.height, portrait.plan.percent], [506, 900, 47]);

  const scaled = prepared({ sourceWidth: 1920, sourceHeight: 1080, frameWidth: 1600, frameHeight: 900, scale: 2 });
  const f = fitSize(1600, 900, 1200, 900);
  assert.deepEqual(scaled.plan, { width: f.w, height: f.h, percent: Math.round((f.w / 1600) * 100), sourceWidth: 1920, sourceHeight: 1080, scale: 2 });
  assert.deepEqual([scaled.plan.width, scaled.plan.height, scaled.plan.percent], [1200, 675, 75]);
});

test("physical viewer size floors CSS×DPR and percent uses the frame width", () => {
  const plan = new ViewerFit().plan(base({ width: 800.9, height: 600.9, dpr: 1.25 }));
  const e = fitSize(1920, 1080, 1001, 751);
  assert.deepEqual(plan, { width: e.w, height: e.h, percent: Math.round((e.w / 1920) * 100), sourceWidth: 1920, sourceHeight: 1080, scale: 1 });
});

test("SNAP keeps the original frame 1:1 below 4% zoom and scales at the boundary", () => {
  const exact = prepared({ width: 1015, height: 510, dpr: 1, sourceWidth: 1000, sourceHeight: 500, frameWidth: 1000, frameHeight: 500 });
  assert.deepEqual(exact.plan, { width: 1000, height: 500, percent: 100, sourceWidth: 1000, sourceHeight: 500, scale: 1 });
  const edge = prepared({ width: 1040, height: 520, dpr: 1, sourceWidth: 1000, sourceHeight: 500, frameWidth: 1000, frameHeight: 500 });
  assert.deepEqual(edge.plan, { width: 1040, height: 520, percent: 104, sourceWidth: 1000, sourceHeight: 500, scale: 1 });
});

test("accepts zero connection/revision, rejects malformed or incomplete contexts", () => {
  assert.ok(new ViewerFit().plan(base({ connection: 0, revision: 0 })));
  assert.ok(new ViewerFit().plan(base({ sid: Number.MAX_SAFE_INTEGER, connection: Number.MAX_SAFE_INTEGER, revision: Number.MAX_SAFE_INTEGER })));
  const fit = new ViewerFit();
  assert.equal(fit.plan(null), null);
  for (const missing of ["sid", "connection", "display", "width", "height", "dpr", "sourceWidth", "sourceHeight", "scale", "mode", "zoom", "frameWidth", "frameHeight", "revision"] as const) {
    const ctx = base();
    delete (ctx as unknown as Record<string, unknown>)[missing];
    assert.equal(fit.plan(ctx), null, `missing ${missing}`);
  }
  for (const field of ["width", "height", "dpr", "sourceWidth", "sourceHeight", "scale", "frameWidth", "frameHeight"] as const) {
    for (const bad of [0, -1, NaN, Infinity, -Infinity]) {
      assert.equal(fit.plan(base({ [field]: bad } as Partial<ViewerFitContext>)), null, `${field}=${bad}`);
    }
  }
  for (const field of ["sid", "connection", "revision"] as const) {
    for (const bad of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal(fit.plan(base({ [field]: bad })), null, `${field}=${bad}`);
    }
  }
  for (const bad of ["", "   ", 42 as unknown as string]) assert.equal(fit.plan(base({ display: bad })), null, `display=${String(bad)}`);
  for (const bad of ["other", ""] as const) assert.equal(fit.plan(base({ mode: bad as ViewerFitContext["mode"] })), null, `mode=${bad}`);
  for (const bad of [-1, NaN, Infinity, -Infinity]) assert.equal(fit.plan(base({ zoom: bad })), null, `zoom=${bad}`);
  for (const over of [{ width: 0.4 }, { width: 1e-9, height: 1e-9, dpr: 1e-9 }, { width: 1e300, height: 1e300, dpr: 1e10 }]) {
    assert.equal(fit.plan(base(over)), null, JSON.stringify(over));
  }
});

test("plan is frozen, single-use, and invalidated by a new plan or explicit cancel", () => {
  const fit = new ViewerFit();
  const ctx = base();
  const old = fit.plan(ctx);
  assert.ok(old);
  assert.ok(Object.isFrozen(old));
  const current = fit.plan(ctx);
  assert.ok(current);
  assert.notEqual(old, current);
  assert.equal(fit.apply(old, ctx), false);

  const reissued = new ViewerFit();
  const canceled = reissued.plan(ctx);
  assert.ok(canceled);
  reissued.cancel(canceled);
  assert.equal(reissued.apply(canceled, ctx), false);
  const again = reissued.plan(ctx);
  assert.ok(again);
  assert.equal(reissued.apply(again, ctx), true);
});

test("forged clones and plans from another instance are rejected", () => {
  const { fit, ctx, plan } = prepared();
  assert.equal(fit.apply({ ...plan, width: plan.width + 10 }, ctx), false);
  const clashing = prepared();
  assert.equal(clashing.fit.apply({ ...clashing.plan }, clashing.ctx), false);
  const foreign = prepared();
  assert.equal(new ViewerFit().apply(foreign.plan, foreign.ctx), false);

  const real = prepared();
  assert.equal(real.fit.apply(real.plan, real.ctx), true);
  assert.equal(real.fit.ticket, real.plan);
  assert.equal(real.fit.state, "applied");
  assert.equal(real.fit.apply(real.plan, real.ctx), false);
});

test("apply rechecks snapshot: stale size/DPI, revision, frame, source, scale, mode, zoom, session, display", () => {
  const changes: Partial<ViewerFitContext>[] = [
    { width: 801 }, { height: 601 }, { dpr: 1.25 }, { dpr: 2 },
    { revision: 5 }, { frameWidth: 1600 }, { frameHeight: 900 },
    { sourceWidth: 1280 }, { sourceHeight: 720 }, { scale: 1.25 },
    { mode: "native" }, { mode: "localFit" }, { zoom: 1 },
    { sid: 8 }, { connection: 3 }, { display: "\\\\.\\DISPLAY2" },
  ];
  for (const change of changes) {
    const { fit, ctx, plan } = prepared();
    assert.equal(fit.apply(plan, { ...ctx, ...change }), false, JSON.stringify(change));
    assert.equal(fit.state, "idle");
    assert.equal(fit.ticket, null);
  }
  const mutated = prepared();
  mutated.ctx.revision = 9;
  assert.equal(mutated.fit.apply(mutated.plan, mutated.ctx), false);
  const { fit, plan } = prepared();
  assert.equal(fit.apply(plan, null), false);
});

test("undo requires exact ticket, session/display/settings, localFit and zoom=1; resize and DPR changes are allowed", () => {
  const { fit, ctx, plan } = prepared({ mode: "native", zoom: 1.5 });
  assert.equal(fit.apply(plan, ctx), true);
  const resized = { ...ctx, mode: "localFit" as const, zoom: 1, width: 500.5, height: 400.25, dpr: 2 };
  assert.deepEqual(fit.undo(plan, resized), { mode: "native", zoom: 1.5 });
  assert.equal(fit.state, "restored");
  assert.equal(fit.undo(plan, resized), null);

  const changes: Partial<ViewerFitContext>[] = [
    { sid: 8 }, { connection: 3 }, { display: "\\\\.\\DISPLAY2" },
    { sourceWidth: 1280 }, { sourceHeight: 720 }, { scale: 1.25 },
    { frameWidth: 1600 }, { frameHeight: 900 }, { revision: 5 },
    { mode: "fit" }, { mode: "native" }, { zoom: 1.25 },
  ];
  for (const change of changes) {
    const { fit, ctx, plan } = prepared();
    assert.equal(fit.apply(plan, ctx), true);
    assert.equal(fit.undo(plan, { ...ctx, mode: "localFit" as const, zoom: 1, ...change }), null, JSON.stringify(change));
  }
  const cloned = prepared();
  assert.equal(cloned.fit.apply(cloned.plan, cloned.ctx), true);
  assert.equal(cloned.fit.undo({ ...cloned.plan }, { ...cloned.ctx, mode: "localFit", zoom: 1 }), null);
  const nul = prepared();
  assert.equal(nul.fit.apply(nul.plan, nul.ctx), true);
  assert.equal(nul.fit.undo(nul.plan, null), null);
});

test("release restores the original view once on connection end and resets everything", () => {
  const { fit, ctx, plan } = prepared({ mode: "fit", zoom: 1.75 });
  assert.equal(fit.apply(plan, ctx), true);
  assert.deepEqual(fit.release(), { mode: "fit", zoom: 1.75 });
  assert.equal(fit.release(), null);
  assert.equal(fit.undo(plan, { ...ctx, mode: "localFit", zoom: 1 }), null);
  assert.equal(fit.state, "idle");
  assert.equal(fit.ticket, null);

  const pending = prepared();
  assert.equal(pending.fit.release(), null);
  assert.equal(pending.fit.apply(pending.plan, pending.ctx), false);
});

test("clear discards the ticket without reapplying; conflict marks the state", () => {
  const { fit, ctx, plan } = prepared();
  assert.equal(fit.apply(plan, ctx), true);
  fit.clear();
  assert.equal(fit.undo(plan, { ...ctx, mode: "localFit", zoom: 1 }), null);
  assert.equal(fit.release(), null);
  assert.equal(fit.state, "idle");
  assert.equal(fit.ticket, null);

  const pending = prepared();
  pending.fit.clear();
  assert.equal(pending.fit.apply(pending.plan, pending.ctx), false);

  const conflicted = prepared();
  assert.equal(conflicted.fit.apply(conflicted.plan, conflicted.ctx), true);
  conflicted.fit.conflict();
  assert.equal(conflicted.fit.state, "conflict");
  conflicted.fit.release();
  assert.equal(conflicted.fit.state, "idle");
});
