import assert from "node:assert/strict";
import { test } from "node:test";
import { validItem } from "../../management/batchValidation.ts";
import { validAttempts } from "../../management/reportWatch.ts";
import {
  attemptEvidence, attemptGenerations, attemptKind, type AttemptKind,
} from "../../src/components/management/attemptEvidence.ts";
import type {
  BatchWatchItem, BatchWatchPage, ReportWatchAttempt,
} from "../../src/components/management/contracts.ts";

const startedAt = "2026-12-27T00:00:00.000Z";
const nextClaim = "2026-12-27T00:01:00.000Z";
const asOf = "2026-12-27T00:01:30.000Z";
const nextExpiry = "2026-12-27T00:02:00.000Z";
const watchExpiry = "2026-12-27T00:15:00.000Z";
const watchId = "00000000-0000-4000-8000-000000000001";
const otherWatchId = "00000000-0000-4000-8000-000000000002";
const waiting: BatchWatchItem = {
  id: "synthetic-a", generation: 2, state: "waiting", watchId, finishedAt: null, sequence: null,
};
const busy: BatchWatchItem = { ...waiting, id: "synthetic-b", generation: 10, state: "busy", watchId: null };
const received: BatchWatchItem = { ...waiting, state: "received", finishedAt: asOf, sequence: 42 };
const expired: ReportWatchAttempt = {
  attempt: 1, state: "expired", sequence: 42, claimedAt: startedAt, startedAt: null, expiresAt: nextClaim,
};
const started: ReportWatchAttempt = {
  attempt: 2, state: "started", sequence: 42, claimedAt: nextClaim, startedAt: nextClaim, expiresAt: nextExpiry,
};
const checking: ReportWatchAttempt = { ...started, state: "checking", startedAt: null };
const accepted: ReportWatchAttempt = { ...started, state: "received" };

function page(item: BatchWatchItem, attempts: readonly ReportWatchAttempt[]): BatchWatchPage {
  return {
    scopeRevision: "synthetic-scope",
    operationId: "00000000-0000-4000-8000-000000000000",
    startedAt,
    snapshotHash: "a".repeat(64),
    asOf,
    items: [item, busy],
    attempts: [
      { id: item.id, watchId: item.watchId, attempts },
      { id: busy.id, watchId: null, attempts: [] },
    ],
  };
}

const cases: readonly {
  name: string;
  item: BatchWatchItem;
  history: readonly ReportWatchAttempt[];
  kind: AttemptKind;
}[] = [
  { name: "waiting without attempts", item: waiting, history: [], kind: "none" },
  { name: "received without attempts", item: received, history: [], kind: "none" },
  { name: "latest lease", item: waiting, history: [expired, { ...started, state: "leased", startedAt: null }], kind: "leased" },
  { name: "latest start with repeated sequence", item: waiting, history: [expired, started], kind: "started" },
  { name: "expired lease", item: waiting, history: [expired], kind: "expired" },
  {
    name: "closed lease on interrupted watch",
    item: { ...waiting, state: "interrupted", finishedAt: asOf },
    history: [expired, { ...started, state: "closed", startedAt: null }],
    kind: "closed",
  },
  {
    name: "matching watch receipt leaves attempt checking",
    item: received, history: [expired, checking], kind: "checking",
  },
  {
    name: "checking allows decreasing sequences and receipt before claim with no start timestamp",
    item: { ...received, finishedAt: startedAt, sequence: 41 },
    history: [expired, { ...checking, sequence: 41 }],
    kind: "checking",
  },
  { name: "matching attempt receipt", item: received, history: [expired, accepted], kind: "received" },
];

for (const { name, item, history, kind } of cases) {
  test(name, () => {
    assert.ok(validItem(item, Date.parse(startedAt)));
    const { state, finishedAt, sequence } = item;
    assert.ok(state !== "busy" && state !== "suspended");
    assert.ok(validAttempts(history, asOf, { state, finishedAt, sequence, startedAt, expiresAt: watchExpiry }));
    assert.equal(attemptKind(item.watchId, history), kind);
    assert.equal(attemptKind(null, []), "excluded");
    assert.deepEqual(attemptEvidence(page(item, history)), new Map([
      [item.id, kind], [busy.id, "excluded"],
    ]));
  });
}

test("registration generations are unique and sorted numerically", () => {
  assert.deepEqual(attemptGenerations([]), []);
  assert.deepEqual(attemptGenerations([
    busy, waiting, { ...waiting, generation: 1 }, { ...busy, generation: 2 },
    { ...waiting, generation: Number.MAX_SAFE_INTEGER },
  ]), [1, 2, 10, Number.MAX_SAFE_INTEGER]);
});

test("rejects non-attempt modes, missing timing and mismatched or duplicate rows", () => {
  const selected = page(waiting, [expired, started]);
  const [entry, exclusion] = selected.attempts ?? [];
  assert.ok(entry && exclusion);
  const invalidPages: readonly [string, BatchWatchPage][] = [
    ["ordinary page", { ...selected, attempts: undefined, asOf: undefined }],
    ["follow-up page", { ...selected, attempts: undefined, followUp: [] }],
    ["mixed follow-up and attempt rows", { ...selected, followUp: [] }],
    ["missing asOf", { ...selected, asOf: undefined }],
    ["invalid asOf", { ...selected, asOf: "invalid" }],
    ["short rows", { ...selected, attempts: [entry] }],
    ["surplus rows", { ...selected, attempts: [entry, exclusion, exclusion] }],
    ["reordered rows", { ...selected, attempts: [exclusion, entry] }],
    ["foreign device", { ...selected, attempts: [{ ...entry, id: "synthetic-c" }, exclusion] }],
    ["foreign watch", { ...selected, attempts: [{ ...entry, watchId: otherWatchId }, exclusion] }],
    ["excluded device with attempt", { ...selected, attempts: [entry, { ...exclusion, attempts: [started] }] }],
    [
      "duplicate device with separately matched rows",
      { ...selected, items: [waiting, { ...busy, id: waiting.id }], attempts: [entry, { ...exclusion, id: waiting.id }] },
    ],
    [
      "duplicate watch with separately matched rows",
      {
        ...selected,
        items: [waiting, { ...waiting, id: busy.id }],
        attempts: [entry, { ...entry, id: busy.id }],
      },
    ],
  ];

  for (const [reason, invalid] of invalidPages) {
    assert.equal(attemptEvidence(invalid), null, reason);
  }
});

test("rejects invalid generation and watch presence using the item contract", () => {
  for (const generation of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
    assert.equal(attemptEvidence(page({ ...waiting, generation }, [])), null, String(generation));
  }
  for (const item of [
    { ...waiting, watchId: null },
    { ...waiting, watchId: "synthetic-watch" },
    { ...waiting, state: "busy" as const },
    { ...waiting, state: "suspended" as const },
  ]) {
    assert.equal(attemptEvidence(page(item, [])), null, JSON.stringify(item));
  }
  assert.deepEqual(attemptEvidence(page({ ...waiting, state: "suspended", watchId: null }, [])),
    new Map([[waiting.id, "excluded"], [busy.id, "excluded"]]));
});

test("rejects invalid attempt ordering and lifecycle evidence", () => {
  const thirdClaim = "2026-12-27T00:02:00.000Z";
  const fourthClaim = "2026-12-27T00:03:00.000Z";
  const third: ReportWatchAttempt = { ...expired, attempt: 3, claimedAt: thirdClaim, expiresAt: fourthClaim };
  const fourth: ReportWatchAttempt = {
    ...checking, attempt: 4, claimedAt: fourthClaim, expiresAt: "2026-12-27T00:04:00.000Z",
  };
  const secondExpired: ReportWatchAttempt = { ...started, state: "expired", startedAt: null };
  assert.deepEqual(attemptEvidence({ ...page(waiting, [expired, secondExpired, third]), asOf: fourthClaim }),
    new Map([[waiting.id, "expired"], [busy.id, "excluded"]]));
  assert.equal(attemptEvidence({ ...page(waiting, [expired, secondExpired, third, fourth]), asOf: fourthClaim }), null);
  for (const history of [
    [started], [started, expired], [expired, { ...started, attempt: 1 }],
    [expired, { ...started, attempt: 3 }],
    [{ ...expired, state: "checking" as const }, started],
    [expired, { ...started, claimedAt: startedAt }],
    [expired, { ...started, startedAt: null }],
  ]) {
    assert.equal(attemptEvidence(page(waiting, history)), null, JSON.stringify(history));
  }
});

test("receipt requires matching watch sequence, start and in-lease receipt", () => {
  const invalid: readonly [string, BatchWatchItem, ReportWatchAttempt][] = [
    ["watch waiting", waiting, accepted],
    ["watch sequence differs", { ...received, sequence: 43 }, accepted],
    ["missing start", received, { ...accepted, startedAt: null }],
    ["start before lease", received, { ...accepted, startedAt }],
    ["receipt before start", { ...received, finishedAt: startedAt }, accepted],
    ["receipt at lease expiry", { ...received, finishedAt: nextExpiry }, accepted],
  ];
  for (const [reason, item, attempt] of invalid) {
    assert.equal(attemptEvidence(page(item, [expired, attempt])), null, reason);
  }
});
