import assert from "node:assert/strict";
import { test } from "node:test";
import { inventory } from "./inventory.ts";

const siteReview = {
  siteId: "synthetic-site", cause: "report-delay", affected: 2, revision: "a".repeat(64),
  acknowledgedBy: "synthetic-member", acknowledgedAt: "2026-12-28T11:59:00.000Z",
  owner: "synthetic-member", claimedAt: "2026-12-28T11:59:01.000Z",
};
const request = { scopeRevision: "synthetic-scope", signal: new AbortController().signal };
const command = { action: "claim", revision: siteReview.revision } as const;
const getReview = () => inventory.getSiteReview!(siteReview.siteId, request);
const postReview = () => inventory.reviewSite!(siteReview.siteId, command, request);
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

const observedAt = "2026-12-28T12:00:00.000Z";
const observing = { observedAt, reviewAt: null, priorityAt: null };
const review = { ...observing, reviewAt: "2026-12-28T12:15:00.000Z" };
const priority = { ...review, priorityAt: "2026-12-28T13:00:00.000Z" };

test("site review GET and POST accept legacy, empty and recorded history", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  for (const data of [
    siteReview,
    { ...siteReview, history: null },
    { ...siteReview, history: observing },
    { ...siteReview, history: review },
    { ...siteReview, history: priority },
    {
      ...siteReview,
      history: { observedAt, reviewAt: "2026-12-28T12:17:59.999Z", priorityAt: "2026-12-28T13:02:59.999Z" },
    },
  ]) {
    payload = data;
    assert.deepEqual(await getReview(), { ok: true, data });
    assert.deepEqual(await postReview(), { ok: true, data });
  }
});

test("site review GET and POST reject malformed history and out-of-range stages", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));

  const invalidHistories = [
    "observing",
    [],
    { observedAt, reviewAt: null },
    { ...priority, cycle: "synthetic-cycle" },
    { ...observing, observedAt: null },
    { ...observing, observedAt: "2026-12-28T12:00:00Z" },
    { ...observing, observedAt: "2026-12-28T21:00:00.000+09:00" },
    { ...observing, observedAt: "2026-02-30T12:00:00.000Z" },
    { ...priority, reviewAt: null },
    { ...review, reviewAt: "2026-12-28T11:59:59.999Z" },
    { ...review, reviewAt: "2026-12-28T12:14:59.999Z" },
    { ...review, reviewAt: "2026-12-28T12:18:00.000Z" },
    { ...priority, priorityAt: observedAt },
    { ...priority, priorityAt: "2026-12-28T12:59:59.999Z" },
    { ...priority, priorityAt: "2026-12-28T13:03:00.000Z" },
  ];
  for (const history of invalidHistories) {
    payload = { ...siteReview, history };
    const message = JSON.stringify(history);
    assert.deepEqual(await getReview(), unavailable, `GET ${message}`);
    assert.deepEqual(await postReview(), unavailable, `POST ${message}`);
  }
});
