import assert from "node:assert/strict";
import { test } from "node:test";
import type { FollowupRow } from "../../src/components/management/rolloutFollowup.ts";
import { pilotImpact } from "../../src/components/management/rolloutPilot.ts";

function row(id: string, overrides: Partial<FollowupRow> = {}): FollowupRow {
  return Object.freeze({
    id, generation: 1, os: "macos", arch: "arm64", target: "2.0.0",
    stage: 0, before: "1.0.0", after: "2.0.0",
    receivedAt: "2026-12-27T00:31:00.000Z", outcome: "met",
    ...overrides,
  });
}

test("one of five pilot rows falling short affects all 107 follow-up rows until recovery", () => {
  const rows = Object.freeze(Array.from({ length: 112 }, (_, index) =>
    row(`device-${index}`, { stage: index < 5 ? 0 : index < 25 ? 1 : index < 65 ? 2 : 3 })));
  const [pilot, ...rest] = rows;
  const waiting = row(pilot.id, { outcome: "waiting", after: null, receivedAt: null });

  assert.deepEqual(pilotImpact(Object.freeze([waiting, ...rest])), {
    gaps: new Set([pilot.id]),
    affected: new Set(rows.slice(5).map(({ id }) => id)),
    groups: 1,
  });
  assert.deepEqual(pilotImpact(rows), { gaps: new Set(), affected: new Set(), groups: 0 });
});

test("counts four unmet outcomes and isolates groups by OS, architecture and target", () => {
  const rows = [
    row("below", { outcome: "below", after: "1.5.0" }),
    row("waiting", { outcome: "waiting", after: null, receivedAt: null }),
    row("unverified", { outcome: "unverified", after: null, receivedAt: null }),
    row("changed", { outcome: "changed", after: null, receivedAt: null }),
    row("follow-up", { stage: 1 }),
    row("windows-pilot", { os: "windows", outcome: "waiting", after: null, receivedAt: null }),
    row("windows-follow-up", { os: "windows", stage: 2 }),
    row("x64-pilot", { arch: "x64" }),
    row("x64-follow-up", { arch: "x64", stage: 1, outcome: "below", after: "1.5.0" }),
    row("new-target-pilot", { target: "3.0.0", after: "3.0.0" }),
    row("new-target-follow-up", { target: "3.0.0", stage: 1, after: "3.0.0" }),
  ];
  const expected = {
    gaps: new Set(["below", "waiting", "unverified", "changed", "windows-pilot"]),
    affected: new Set(["follow-up", "windows-follow-up"]),
    groups: 2,
  };
  assert.deepEqual(pilotImpact(Object.freeze(rows)), expected);
  assert.deepEqual(pilotImpact(Object.freeze([...rows].reverse())), expected);
});

test("rejects empty input, duplicate IDs, invalid stages and invalid pilot sizes", () => {
  const pilot = row("pilot");
  assert.equal(pilotImpact([]), null);
  assert.equal(pilotImpact([pilot, row(pilot.id, { arch: "x64" })]), null);
  for (const stage of [-1, 0.5, 4, NaN, Infinity]) {
    assert.equal(pilotImpact([pilot, row("invalid-stage", { stage })]), null, `stage ${stage}`);
  }
  assert.equal(pilotImpact([pilot, row("missing-pilot", { arch: "x64", stage: 1 })]), null);
  assert.equal(pilotImpact(Array.from({ length: 6 }, (_, index) => row(`pilot-${index}`))), null);
});
