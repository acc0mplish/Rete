import assert from "node:assert/strict";
import { test } from "node:test";
import type { ReportControl } from "../../src/components/management/contracts.ts";
import { matchesReportControlReceipt } from "../../src/components/management/reportControlReceipt.ts";

const actorId = "admin-001";
const earlierEvent = {
  action: "resume",
  actor: "admin-002",
  recordedAt: "2026-12-27T00:00:00.000Z",
} as const;
const suspendEvent = {
  action: "suspend",
  actor: actorId,
  recordedAt: "2026-12-28T00:00:00.000Z",
} as const;
const before: ReportControl = {
  id: "device-001",
  generation: 3,
  suspended: false,
  revision: "a".repeat(64),
  events: [earlierEvent],
};
const suspended: ReportControl = {
  ...before,
  suspended: true,
  revision: "b".repeat(64),
  events: [suspendEvent, { ...earlierEvent }],
};

test("matches suspension and resumption receipts for the requested actor", () => {
  const resumed: ReportControl = {
    ...suspended,
    suspended: false,
    revision: "c".repeat(64),
    events: [
      { action: "resume", actor: actorId, recordedAt: "2026-12-29T00:00:00.000Z" },
      ...suspended.events,
    ],
  };
  assert.equal(matchesReportControlReceipt(before, suspended, actorId), true);
  assert.equal(matchesReportControlReceipt(suspended, resumed, actorId), true);
});

test("rejects receipts with a mismatched target, state, revision, or latest event", () => {
  const mismatches: Record<string, Partial<ReportControl>> = {
    id: { id: "device-002" },
    generation: { generation: before.generation + 1 },
    state: { suspended: before.suspended },
    revision: { revision: before.revision },
    "invalid revision": { revision: "invalid" },
    "missing latest event": { events: [] },
    "wrong action": { events: [{ ...suspendEvent, action: "resume" }, earlierEvent] },
    "wrong actor": { events: [{ ...suspendEvent, actor: "admin-003" }, earlierEvent] },
    "invalid timestamp": { events: [{ ...suspendEvent, recordedAt: "2026-02-30T00:00:00.000Z" }, earlierEvent] },
  };
  for (const [reason, changes] of Object.entries(mismatches)) {
    assert.equal(matchesReportControlReceipt(before, { ...suspended, ...changes }, actorId), false, reason);
  }
});

test("requires exact action, actor, timestamp, and length for retained history", () => {
  const mismatches: Record<string, ReportControl["events"]> = {
    action: [suspendEvent, { ...earlierEvent, action: "suspend" }],
    actor: [suspendEvent, { ...earlierEvent, actor: actorId }],
    timestamp: [suspendEvent, { ...earlierEvent, recordedAt: "2026-12-27T00:00:00Z" }],
    missing: [suspendEvent],
    extra: [suspendEvent, earlierEvent, earlierEvent],
  };
  for (const [reason, events] of Object.entries(mismatches)) {
    assert.equal(matchesReportControlReceipt(before, { ...suspended, events }, actorId), false, reason);
  }
});

test("retains the first 19 events in order at the 20-event boundary", () => {
  const history = Array.from({ length: 20 }, (_, index) => ({
    ...earlierEvent,
    action: index % 2 === 0 ? "resume" : "suspend",
    recordedAt: new Date(Date.UTC(2026, 11, 27, 0, 0, 19 - index)).toISOString(),
  }) satisfies ReportControl["events"][number]);
  const retained = history.slice(0, 19);
  for (const previousEvents of [retained, history]) {
    const previous = { ...before, events: previousEvents };
    const receipt = { ...suspended, events: [suspendEvent, ...retained] };
    assert.equal(matchesReportControlReceipt(previous, receipt, actorId), true);
  }

  const previous = { ...before, events: history };
  for (const events of [history, history.slice(1), [...retained].reverse()]) {
    const receipt = { ...suspended, events: [suspendEvent, ...events] };
    assert.equal(matchesReportControlReceipt(previous, receipt, actorId), false);
  }
});

test("matches resumption after a site move with no previous control history", () => {
  const moved = { ...before, suspended: true, events: [] };
  const resumeEvent = { ...suspendEvent, action: "resume" } as const;
  const resumed = { ...before, revision: suspended.revision, events: [resumeEvent] };

  assert.equal(matchesReportControlReceipt(moved, resumed, actorId), true);
  assert.equal(matchesReportControlReceipt(moved, { ...resumed, events: [resumeEvent, earlierEvent] }, actorId), false);
});
