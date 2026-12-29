import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnrollmentEvent } from "../../src/components/management/contracts.ts";
import { generationOptions } from "../../src/components/management/generationOptions.ts";

function event(generation: number, recordedAt = "2026-12-27T00:00:00Z"): EnrollmentEvent {
  return Object.freeze({ kind: "registered", generation, siteId: "site-1", recordedAt });
}

const invalidGenerations = [0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1];

test("orders available lower generations and keeps the first server record for each", () => {
  const oldest = event(1);
  const first = event(4, "2026-12-26T00:00:00Z");
  const duplicate = event(4, "2026-12-28T00:00:00Z");
  const events = Object.freeze([oldest, event(7), first, duplicate, event(6)]);

  const options = generationOptions(6, events);

  assert.deepEqual(options, [first, oldest]);
  assert.equal(options[0], first);
  assert.deepEqual(events.map((record) => record.generation), [1, 7, 4, 4, 6]);
});

test("returns no options when there are no eligible records", () => {
  assert.deepEqual(generationOptions(6, []), []);
  assert.deepEqual(generationOptions(1, [event(1), event(2)]), []);
});

test("ignores invalid event generations and accepts safe boundary values", () => {
  const previous = event(Number.MAX_SAFE_INTEGER - 1);
  const events = [...invalidGenerations.map((generation) => event(generation)), previous];

  assert.deepEqual(generationOptions(Number.MAX_SAFE_INTEGER, events), [previous]);
});

test("returns no options for invalid reference generations", () => {
  const events = [event(1)];

  for (const generation of invalidGenerations) {
    assert.deepEqual(generationOptions(generation, events), []);
  }
});
