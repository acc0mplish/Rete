import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyWatermarkLifecycle,
  reconcileWatermarkLifecycle,
  selectLiveSurface,
  type LiveSurfaceSnapshot,
} from "../src/lib/live-surface.ts";
import type { MinimapApprovalProvider } from "../src/lib/minimap-session.ts";
import type { RegionCaptureProvider } from "../src/lib/region-capture-session.ts";

const NOW = 1_700_000_000_000;

type CurrentSurface = Parameters<typeof selectLiveSurface>[0];

const dummyMinimap: MinimapApprovalProvider = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
};

const dummyRegion: RegionCaptureProvider = {
  getSnapshot: () => undefined,
  subscribe: () => () => {},
};

function setup(overrides: {
  bound?: Partial<LiveSurfaceSnapshot>;
  current?: Partial<CurrentSurface>;
} = {}) {
  const screen = { id: "screen-1" };
  const display = { id: "display-1" };
  const current: CurrentSurface = {
    state: "live",
    screen,
    currentDisplay: 0,
    displays: [display],
    shown: [0],
    ...overrides.current,
  };
  const bound: LiveSurfaceSnapshot = {
    screen,
    display,
    displayIndex: 0,
    ...overrides.bound,
  };
  return { current, bound };
}

function watermarkOf(result: ReturnType<typeof selectLiveSurface>) {
  assert.ok(result);
  return { watermark: result.watermark, expiresAt: result.expiresAt };
}

describe("selectLiveSurface", () => {
  it("returns undefined when there is no bound report", () => {
    const { current } = setup();
    assert.equal(selectLiveSurface(current, undefined, NOW), undefined);
  });

  it("returns unknown watermark when the bound report has no watermark", () => {
    const { current, bound } = setup();
    assert.deepEqual(selectLiveSurface(current, bound, NOW), {
      minimap: undefined,
      region: undefined,
      watermark: "unknown",
      expiresAt: null,
    });
  });

  it("returns undefined for non-live surfaces", () => {
    for (const state of ["inactive", "preview", "hidden", "active", ""]) {
      const { current, bound } = setup();
      assert.equal(selectLiveSurface({ ...current, state }, bound, NOW), undefined);
    }
  });

  it("returns undefined on wrong screen object", () => {
    const { current, bound } = setup();
    assert.equal(
      selectLiveSurface(current, { ...bound, screen: { id: "screen-2" } }, NOW),
      undefined,
    );
    assert.equal(selectLiveSurface({ ...current, screen: null }, bound, NOW), undefined);
  });

  it("returns undefined when the display is replaced at the same index", () => {
    const { current, bound } = setup();
    assert.equal(
      selectLiveSurface({ ...current, displays: [{ id: "display-new" }] }, bound, NOW),
      undefined,
    );
  });

  it("returns undefined on reconnect with fresh screen and display objects", () => {
    const { current, bound } = setup();
    const reconnected: CurrentSurface = {
      ...current,
      screen: { id: "screen-1" },
      displays: [{ id: "display-1" }],
    };
    assert.equal(selectLiveSurface(reconnected, bound, NOW), undefined);
  });

  it("does not synthesize migration across indices, stale shown indices, or empty displays", () => {
    const { current, bound } = setup();
    assert.equal(
      selectLiveSurface({ ...current, currentDisplay: 1 }, bound, NOW),
      undefined,
    );
    assert.equal(selectLiveSurface({ ...current, displays: [] }, bound, NOW), undefined);
    assert.equal(selectLiveSurface({ ...current, shown: [1] }, bound, NOW), undefined);
    assert.equal(selectLiveSurface({ ...current, shown: [0, 1] }, bound, NOW), undefined);
    assert.equal(selectLiveSurface({ ...current, shown: [] }, bound, NOW), undefined);
    assert.equal(
      selectLiveSurface({ ...current, currentDisplay: -1, shown: [-1] }, bound, NOW),
      undefined,
    );
  });

  it("allows multiple connected displays when exactly one is shown and bound exactly", () => {
    const first = { id: "display-1" };
    const second = { id: "display-2" };
    const screen = { id: "screen-1" };
    const secondCurrent: CurrentSurface = {
      state: "live",
      screen,
      currentDisplay: 1,
      displays: [first, second],
      shown: [1],
    };
    const secondBound: LiveSurfaceSnapshot = {
      screen,
      display: second,
      displayIndex: 1,
    };
    const result = selectLiveSurface(secondCurrent, secondBound, NOW);
    assert.ok(result);
    assert.equal(result.watermark, "unknown");
    assert.equal(result.expiresAt, null);

    const firstBound: LiveSurfaceSnapshot = {
      screen,
      display: first,
      displayIndex: 1,
    };
    assert.equal(selectLiveSurface(secondCurrent, firstBound, NOW), undefined);

    const indexZeroBound: LiveSurfaceSnapshot = {
      screen,
      display: first,
      displayIndex: 0,
    };
    assert.equal(selectLiveSurface(secondCurrent, indexZeroBound, NOW), undefined);

    const outOfRangeCurrent: CurrentSurface = {
      ...secondCurrent,
      currentDisplay: 2,
      shown: [2],
    };
    const outOfRangeBound: LiveSurfaceSnapshot = {
      screen,
      display: { id: "display-3" },
      displayIndex: 2,
    };
    assert.equal(
      selectLiveSurface(outOfRangeCurrent, outOfRangeBound, NOW),
      undefined,
    );

    const multipleShownCurrent: CurrentSurface = {
      ...secondCurrent,
      shown: [0, 1],
    };
    assert.equal(
      selectLiveSurface(multipleShownCurrent, secondBound, NOW),
      undefined,
    );
  });

  it("reports applied watermark only with valid, fresh, bounded host evidence", () => {
    const { current, bound } = setup({
      bound: {
        watermark: {
          source: "host",
          applied: true,
          observedAt: NOW - 1_000,
          expiresAt: NOW + 5_000,
        },
      },
    });
    assert.deepEqual(watermarkOf(selectLiveSurface(current, bound, NOW)), {
      watermark: "applied",
      expiresAt: NOW + 5_000,
    });
  });

  it("reports inactive watermark for trusted applied=false evidence", () => {
    const { current, bound } = setup({
      bound: {
        watermark: {
          source: "host",
          applied: false,
          observedAt: NOW,
          expiresAt: NOW + 15_000,
        },
      },
    });
    assert.deepEqual(watermarkOf(selectLiveSurface(current, bound, NOW)), {
      watermark: "inactive",
      expiresAt: NOW + 15_000,
    });
  });

  it("treats expired evidence as unknown", () => {
    const { current, bound } = setup({
      bound: {
        watermark: {
          source: "host",
          applied: true,
          observedAt: NOW - 5_000,
          expiresAt: NOW,
        },
      },
    });
    assert.deepEqual(watermarkOf(selectLiveSurface(current, bound, NOW)), {
      watermark: "unknown",
      expiresAt: null,
    });
  });

  it("rejects future, stale, and over-bounded evidence", () => {
    const cases: Array<[number, number, number]> = [
      [NOW + 1, NOW + 1_000, NOW],
      [NOW - 15_001, NOW + 1, NOW],
      [NOW - 16_000, NOW + 1_000, NOW],
      [NOW, NOW + 15_001, NOW],
      [NOW, NOW, NOW],
    ];
    for (const [observedAt, expiresAt, now] of cases) {
      const { current, bound } = setup({
        bound: {
          watermark: { source: "host", applied: true, observedAt, expiresAt },
        },
      });
      assert.deepEqual(watermarkOf(selectLiveSurface(current, bound, now)), {
        watermark: "unknown",
        expiresAt: null,
      });
    }
  });

  it("rejects malformed host evidence and non-boolean applied", () => {
    const { current, bound } = setup();
    const bad = [
      { source: "client", applied: true, observedAt: NOW, expiresAt: NOW + 1_000 },
      { source: "host", applied: "yes", observedAt: NOW, expiresAt: NOW + 1_000 },
      { source: "host", applied: true, observedAt: NOW + 0.5, expiresAt: NOW + 1_000 },
      { source: "host", applied: true, observedAt: NOW, expiresAt: Number.NaN },
      { source: "host", applied: true, observedAt: NOW, expiresAt: Number.MAX_SAFE_INTEGER + 1 },
    ];
    for (const watermark of bad) {
      const malformed: LiveSurfaceSnapshot = {
        ...bound,
        watermark: watermark as unknown as LiveSurfaceSnapshot["watermark"],
      };
      assert.deepEqual(watermarkOf(selectLiveSurface(current, malformed, NOW)), {
        watermark: "unknown",
        expiresAt: null,
      });
    }
  });

  it("renews watermark on a new bound snapshot without migrating surface identity", () => {
    const { current, bound } = setup({
      bound: {
        watermark: {
          source: "host",
          applied: true,
          observedAt: NOW - 1_000,
          expiresAt: NOW + 2_000,
        },
      },
    });
    assert.deepEqual(watermarkOf(selectLiveSurface(current, bound, NOW)), {
      watermark: "applied",
      expiresAt: NOW + 2_000,
    });

    const renewed: LiveSurfaceSnapshot = {
      ...bound,
      watermark: {
        source: "host",
        applied: true,
        observedAt: NOW + 1_000,
        expiresAt: NOW + 10_000,
      },
    };
    assert.deepEqual(watermarkOf(selectLiveSurface(current, bound, NOW + 5_000)), {
      watermark: "unknown",
      expiresAt: null,
    });
    assert.deepEqual(watermarkOf(selectLiveSurface(current, renewed, NOW + 5_000)), {
      watermark: "applied",
      expiresAt: NOW + 10_000,
    });

    const newDisplay = { id: "display-1" };
    const migrated: CurrentSurface = {
      ...current,
      displays: [newDisplay],
      screen: { id: "screen-1" },
    };
    const moved: LiveSurfaceSnapshot = {
      ...renewed,
      screen: migrated.screen,
      display: newDisplay,
    };
    assert.equal(selectLiveSurface(migrated, renewed, NOW + 5_000), undefined);
    assert.deepEqual(watermarkOf(selectLiveSurface(migrated, moved, NOW + 5_000)), {
      watermark: "applied",
      expiresAt: NOW + 10_000,
    });
  });

  it("requires a bound surfaceEpoch matching the current surfaceEpoch object", () => {
    const { current, bound } = setup({
      bound: {
        minimap: dummyMinimap,
        region: dummyRegion,
        watermark: {
          source: "host",
          applied: true,
          observedAt: NOW - 1_000,
          expiresAt: NOW + 5_000,
        },
      },
    });
    const surfaceEpoch = {};
    const currentWithEpoch = { ...current, surfaceEpoch };

    assert.equal(selectLiveSurface(currentWithEpoch, bound, NOW), undefined);
    assert.equal(
      selectLiveSurface(currentWithEpoch, { ...bound, surfaceEpoch: {} }, NOW),
      undefined,
    );

    const matchingBound = { ...bound, surfaceEpoch };
    const result = selectLiveSurface(currentWithEpoch, matchingBound, NOW);
    assert.ok(result);
    assert.equal(result.minimap, dummyMinimap);
    assert.equal(result.region, dummyRegion);
    assert.deepEqual(watermarkOf(result), {
      watermark: "applied",
      expiresAt: NOW + 5_000,
    });
  });

  it("rejects an old bound after A-B-A reuses the same screen and display objects with a new surfaceEpoch", () => {
    const { current: currentA, bound: baseBoundA } = setup({
      bound: {
        minimap: dummyMinimap,
        region: dummyRegion,
        watermark: {
          source: "host",
          applied: true,
          observedAt: NOW - 1_000,
          expiresAt: NOW + 5_000,
        },
      },
    });
    const screenA = currentA.screen;
    const displayA = currentA.displays[0];
    const epochA = {};
    const currentWithEpochA = { ...currentA, surfaceEpoch: epochA };
    const boundA = { ...baseBoundA, surfaceEpoch: epochA };

    const screenB = { id: "screen-b" };
    const displayB = { id: "display-b" };
    const epochB = {};
    const currentB = { ...currentA, screen: screenB, displays: [displayB], surfaceEpoch: epochB };
    const boundB = { ...baseBoundA, screen: screenB, display: displayB, surfaceEpoch: epochB };

    assert.ok(selectLiveSurface(currentWithEpochA, boundA, NOW));
    assert.ok(selectLiveSurface(currentB, boundB, NOW));

    const epochReturn = {};
    const currentReturnedToA = {
      ...currentA,
      screen: screenA,
      displays: [displayA],
      surfaceEpoch: epochReturn,
    };
    assert.equal(currentReturnedToA.screen, currentWithEpochA.screen);
    assert.equal(currentReturnedToA.displays[0], currentWithEpochA.displays[0]);
    assert.equal(selectLiveSurface(currentReturnedToA, boundA, NOW), undefined);
    assert.equal(selectLiveSurface(currentReturnedToA, boundB, NOW), undefined);

    const freshBoundA = { ...boundA, surfaceEpoch: epochReturn };
    const freshResult = selectLiveSurface(currentReturnedToA, freshBoundA, NOW);
    assert.ok(freshResult);
    assert.equal(freshResult.minimap, dummyMinimap);
    assert.equal(freshResult.region, dummyRegion);
    assert.deepEqual(watermarkOf(freshResult), {
      watermark: "applied",
      expiresAt: NOW + 5_000,
    });
  });

  it("passes providers through without granting approval or mutating input", () => {
    const { current, bound } = setup({
      bound: { minimap: dummyMinimap, region: dummyRegion },
    });
    const currentBefore = { ...current };
    const boundBefore = { ...bound };
    const result = selectLiveSurface(current, bound, NOW);
    assert.ok(result);
    assert.equal(result.minimap, dummyMinimap);
    assert.equal(result.region, dummyRegion);
    assert.notEqual(result, bound);
    assert.deepEqual(current, currentBefore);
    assert.deepEqual(bound, boundBefore);
  });
});

describe("watermark lifecycle", () => {
  it("does not resurrect expired evidence when the wall clock rolls back", () => {
    const evidence = {
      source: "host" as const,
      applied: true,
      observedAt: NOW - 1_000,
      expiresAt: NOW + 5_000,
    };
    const { current, bound } = setup({ bound: { watermark: evidence } });

    const started = reconcileWatermarkLifecycle(undefined, evidence, NOW, 1_000);
    assert.equal(started.status, "active");
    assert.equal(started.expiresAt, NOW + 5_000);
    assert.equal(started.remainingMs, 5_000);

    // After a wall-clock rollback the pure selector alone would call the same
    // evidence fresh again; the monotonic deadline must keep it expired.
    const rollbackWall = NOW - 500;
    const rawAfterRollback = selectLiveSurface(current, bound, rollbackWall);
    assert.deepEqual(watermarkOf(rawAfterRollback), {
      watermark: "applied",
      expiresAt: NOW + 5_000,
    });

    const expired = reconcileWatermarkLifecycle(started.lifecycle, evidence, rollbackWall, 6_000);
    assert.equal(expired.status, "expired");
    assert.deepEqual(watermarkOf(applyWatermarkLifecycle(rawAfterRollback, expired)), {
      watermark: "unknown",
      expiresAt: null,
    });

    // Re-observing the same immutable evidence object keeps it expired even
    // while the rolled-back wall clock still satisfies the selector.
    const stillExpired = reconcileWatermarkLifecycle(expired.lifecycle, evidence, NOW - 900, 100_000);
    assert.equal(stillExpired.status, "expired");
    assert.deepEqual(
      watermarkOf(
        applyWatermarkLifecycle(
          selectLiveSurface(current, bound, NOW - 900),
          stillExpired,
        ),
      ),
      { watermark: "unknown", expiresAt: null },
    );
  });

  it("expires on a forward wall-clock jump before the monotonic deadline", () => {
    const evidence = {
      source: "host" as const,
      applied: true,
      observedAt: NOW - 1_000,
      expiresAt: NOW + 5_000,
    };
    const started = reconcileWatermarkLifecycle(undefined, evidence, NOW, 100);
    assert.equal(started.status, "active");
    const jumped = reconcileWatermarkLifecycle(started.lifecycle, evidence, NOW + 5_000, 200);
    assert.equal(jumped.status, "expired");
  });

  it("starts a fresh capped deadline for distinct fresh evidence after expiry", () => {
    const oldEvidence = {
      source: "host" as const,
      applied: true,
      observedAt: NOW - 1_000,
      expiresAt: NOW + 5_000,
    };
    const oldStarted = reconcileWatermarkLifecycle(undefined, oldEvidence, NOW, 0);
    const oldExpired = reconcileWatermarkLifecycle(oldStarted.lifecycle, oldEvidence, NOW - 500, 6_000);
    assert.equal(oldExpired.status, "expired");

    const freshEvidence = {
      source: "host" as const,
      applied: true,
      observedAt: NOW - 200,
      expiresAt: NOW + 4_000,
    };
    // Passing the old lifecycle proves the key is immutable evidence identity.
    const fresh = reconcileWatermarkLifecycle(oldExpired.lifecycle, freshEvidence, NOW - 100, 10_000);
    assert.equal(fresh.status, "active");
    const freshLifecycle = fresh.lifecycle;
    assert.ok(freshLifecycle);
    assert.notEqual(freshLifecycle, oldExpired.lifecycle);
    assert.equal(fresh.expiresAt, NOW + 4_000);
    assert.equal(fresh.remainingMs, 4_100);
    assert.equal(freshLifecycle.deadline, 14_100);
    assert.equal(
      reconcileWatermarkLifecycle(fresh.lifecycle, freshEvidence, NOW - 100, 14_099).status,
      "active",
    );
    assert.equal(
      reconcileWatermarkLifecycle(fresh.lifecycle, freshEvidence, NOW - 100, 14_100).status,
      "expired",
    );

    const { current, bound } = setup({ bound: { watermark: freshEvidence } });
    const raw = selectLiveSurface(current, bound, NOW - 100);
    assert.deepEqual(watermarkOf(applyWatermarkLifecycle(raw, fresh)), {
      watermark: "applied",
      expiresAt: NOW + 4_000,
    });
  });

  it("never promotes preview or malformed evidence to host status", () => {
    const { current, bound } = setup({ bound: { minimap: dummyMinimap, region: dummyRegion } });
    const preview = selectLiveSurface({ ...current, state: "preview" }, bound, NOW);
    assert.equal(preview, undefined);
    const malformed = reconcileWatermarkLifecycle(
      undefined,
      { source: "client", applied: true, observedAt: NOW, expiresAt: NOW + 1_000 } as unknown as NonNullable<LiveSurfaceSnapshot["watermark"]>,
      NOW,
      0,
    );
    assert.equal(malformed.status, "none");
    assert.equal(applyWatermarkLifecycle(preview, malformed), undefined);
  });
});
