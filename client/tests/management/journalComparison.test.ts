import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReportWatchAttempt } from "../../src/components/management/contracts.ts";
import { compareJournal } from "../../src/components/management/journalComparison.ts";
import type { JournalFields, JournalTarget } from "../../src/components/management/journalComparison.ts";

const fields: JournalFields = {
  id: "device-001",
  generation: "2",
  operationId: "12345678-abcd-4abc-8abc-123456789abc",
  attempt: "1",
  sequence: "42",
  phase: "accepted",
};

const received: ReportWatchAttempt = {
  attempt: 1,
  sequence: 42,
  state: "received",
  claimedAt: "2026-12-28T01:00:00.000Z",
  startedAt: "2026-12-28T01:00:01.000Z",
  expiresAt: "2026-12-28T01:01:00.000Z",
};

const target: JournalTarget = {
  id: fields.id,
  generation: 2,
  operationId: fields.operationId,
  attempts: [received],
};

test("rejects malformed or partial recovery input", () => {
  const invalidRecovery = [
    { state: "unknown", localSequence: "42" },
    { state: "Recorded", localSequence: "42" },
    { state: "", localSequence: "42" },
    { state: "recorded", localSequence: "" },
    ...["0", "-42", "042", "4.2e1", "42 ", "9007199254740992"].map(
      (localSequence) => ({ state: "recorded", localSequence }),
    ),
  ];

  for (const recovery of invalidRecovery) {
    assert.equal(compareJournal(target, fields, recovery), "invalid", JSON.stringify(recovery));
  }
});

test("recorded recovery requires an accepted phase and a current local sequence", () => {
  assert.equal(compareJournal(target, fields, { state: "recorded", localSequence: "41" }), "inconsistent");
  assert.equal(compareJournal(target, { ...fields, phase: "sending" }, {
    state: "recorded",
    localSequence: "42",
  }), "inconsistent");
  assert.equal(compareJournal(target, fields, { state: "recorded", localSequence: "42" }), "received");
});

test("checking recovery holds matching attempts for field verification", () => {
  assert.equal(compareJournal(target, fields, { state: "checking", localSequence: "41" }), "checking");
});

test("recovery state cannot override older keys or a mismatched attempt or sequence", () => {
  for (const state of ["checking", "recorded"]) {
    const recovery = { state, localSequence: "41" };
    assert.equal(compareJournal(target, { ...fields, generation: "1" }, recovery), "generation");
    assert.equal(compareJournal(target, { ...fields, attempt: "2" }, recovery), "attempt");
    assert.equal(compareJournal(target, { ...fields, sequence: "43" }, recovery), "sequence");
  }
});

test("omitted and blank recovery preserve manual comparison", () => {
  const blank = { state: "", localSequence: "" };
  const sending = { ...fields, phase: "sending" };
  assert.equal(compareJournal(target, fields), "received");
  assert.equal(compareJournal(target, sending), "unconfirmed");
  assert.equal(compareJournal(target, fields, blank), "received");
  assert.equal(compareJournal(target, sending, blank), "unconfirmed");
});

test("invalid journal input takes precedence over key mismatches", () => {
  const invalidValues: Record<keyof JournalFields, readonly string[]> = {
    id: ["", "device 001", "device\t001", "device-001\n", "device.001", "x".repeat(65)],
    generation: ["", "0", "-1", "02", "+2", "2.0", "2e0", "2\n", "9007199254740992"],
    operationId: [
      fields.operationId.toUpperCase(),
      fields.operationId.replace("-4abc-", "-5abc-"),
      fields.operationId.replace("-8abc-", "-7abc-"),
      fields.operationId + "\n",
    ],
    attempt: ["0", "4", "01", "1.0", "1\n"],
    sequence: ["0", "-42", "042", "4.2e1", "42 ", "9007199254740992"],
    phase: ["", "Accepted", "received", "accepted "],
  };

  for (const field of Object.keys(invalidValues) as (keyof JournalFields)[]) {
    for (const value of invalidValues[field]) {
      const mismatchedTarget = { ...target, id: "another-device" };
      assert.equal(compareJournal(mismatchedTarget, { ...fields, [field]: value }), "invalid",
        `${field} = ${JSON.stringify(value)}`);
    }
  }
});

test("accepts the maximum ID length, safe integers, and attempt three", () => {
  const id = "A0_-".repeat(16);
  const maximum = Number.MAX_SAFE_INTEGER;
  assert.equal(compareJournal({
    ...target,
    id,
    generation: maximum,
    attempts: [{ ...received, attempt: 3, sequence: maximum }],
  }, {
    ...fields,
    id,
    generation: String(maximum),
    attempt: "3",
    sequence: String(maximum),
  }), "received");
});

test("reports the first mismatched key in device, generation, operation, attempt, sequence order", () => {
  const cases = [
    [{ id: "other-device", generation: "1" }, "device"],
    [{ generation: "1", operationId: "abcdef01-abcd-4abc-8abc-123456789abc" }, "generation"],
    [{ operationId: "abcdef01-abcd-4abc-8abc-123456789abc", attempt: "2" }, "operation"],
    [{ attempt: "2", sequence: "43" }, "attempt"],
    [{ sequence: "43" }, "sequence"],
  ] as const satisfies readonly (readonly [Partial<JournalFields>, ReturnType<typeof compareJournal>])[];

  for (const [overrides, expected] of cases) {
    assert.equal(compareJournal(target, { ...fields, ...overrides }), expected);
  }
});

test("same device, operation, attempt and sequence cannot match an earlier generation", () => {
  assert.equal(compareJournal(target, { ...fields, generation: "1" }), "generation");
});

test("matches sequence against the unique attempt number regardless of row order", () => {
  const second = { ...received, attempt: 2, sequence: 43 };
  const reordered = { ...target, attempts: [second, received] };
  assert.equal(compareJournal(reordered, fields), "received");
  assert.equal(compareJournal(reordered, { ...fields, attempt: "2", sequence: "43" }), "received");
  assert.equal(compareJournal(reordered, { ...fields, attempt: "2" }), "sequence");

  const duplicate = { ...second, sequence: 44 };
  assert.equal(compareJournal({ ...target, attempts: [second, received, duplicate] },
    { ...fields, attempt: "2", sequence: "43" }), "attempt");
  assert.equal(compareJournal({ ...target, attempts: [received, received] }, fields), "attempt");
  assert.equal(compareJournal({ ...target, attempts: [] }, fields), "attempt");
});

test("only received server state paired with accepted journal phase confirms receipt", () => {
  const phases = ["starting", "sending", "accepted"] as const;
  const expected = {
    leased: ["unconfirmed", "unconfirmed", "unconfirmed"],
    started: ["unconfirmed", "unconfirmed", "unconfirmed"],
    expired: ["unconfirmed", "unconfirmed", "unconfirmed"],
    closed: ["unconfirmed", "unconfirmed", "unconfirmed"],
    checking: ["unconfirmed", "unconfirmed", "unconfirmed"],
    received: ["unconfirmed", "unconfirmed", "received"],
  } satisfies Record<ReportWatchAttempt["state"], readonly [
    ReturnType<typeof compareJournal>, ReturnType<typeof compareJournal>, ReturnType<typeof compareJournal>,
  ]>;

  for (const state of Object.keys(expected) as ReportWatchAttempt["state"][]) {
    const attempts = [{ ...received, state }];
    assert.deepEqual(
      phases.map((phase) => compareJournal({ ...target, attempts }, { ...fields, phase })),
      expected[state],
      state,
    );
  }
});
