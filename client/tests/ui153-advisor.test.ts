import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  advisorCodecView, advisorQualityAuthority, advisorQualityTarget, advisorQualityView,
  advisorQueueView, advisorSessionView, supportMutationAccepted,
} from "../management/supportAdvisor.ts";
import type { ReviewedAssignment, SupportCommand, SupportReview } from "../management/supportQueue.ts";
import type { SessionQualityAuthority } from "../management/sessionQuality.ts";

const baseItem: ReviewedAssignment = {
  deviceId: "pc-1", site: "a", generation: 2, revision: "r1",
  assigned: false, assignedToYou: false, controllerAcknowledged: false, hostAcknowledged: false,
  priorRevoked: false, hostConfirmedStop: false, historical: false, actions: ["claim"], events: [],
};

test("advisor queue view separates waiting, in-progress and completed scopes", () => {
  const assigned: ReviewedAssignment = {
    ...baseItem, revision: "r2", assigned: true, assignedToYou: true,
    controllerAcknowledged: true, actions: ["controller-ack"],
  };
  const hostAcknowledged: ReviewedAssignment = {
    ...assigned, revision: "r3", hostAcknowledged: true, actions: [],
  };
  const handedOver: ReviewedAssignment = {
    ...assigned, revision: "r4", assignedToYou: false, actions: [],
  };
  const revoked: ReviewedAssignment = {
    ...assigned, revision: "r5", priorRevoked: true, actions: ["offboard"],
  };
  const retired: ReviewedAssignment = {
    ...assigned, revision: "r6", historical: true, assignedToYou: false, actions: [],
  };
  const review: SupportReview = {
    site: "a", reviewRevision: "review-1",
    items: [baseItem, assigned, hostAcknowledged, handedOver, revoked, retired],
  };
  const view = advisorQueueView(review, "a");
  assert.ok(view);
  assert.deepEqual(view.phases.waiting.map(entry => entry.item.revision), ["r1"]);
  assert.deepEqual(view.phases["in-progress"].map(entry => entry.item.revision), ["r2", "r3", "r4"]);
  assert.deepEqual(view.phases.completed.map(entry => entry.item.revision), ["r5", "r6"]);
  assert.equal(view.items.find(entry => entry.item.revision === "r4")?.owned, false);
  assert.equal(view.items.find(entry => entry.item.revision === "r5")?.status, "waiting-stop");
  assert.equal(view.items.find(entry => entry.item.revision === "r6")?.status, "retired");
  assert.equal(advisorQueueView(review, "b"), null);
  assert.equal(advisorQueueView({ ...review, items: [...review.items, { ...baseItem, site: "b" }] }, "a"), null);
});

test("mutation outcome must match the exact scoped command and show a change", () => {
  const previous: SupportReview = { site: "a", reviewRevision: "review-1", items: [baseItem] };
  const command: SupportCommand = {
    action: "claim", site: "a", deviceId: "pc-1", generation: 2,
    revision: "r1", authorityRevision: "review-1",
  };
  const claimed: ReviewedAssignment = {
    ...baseItem, revision: "r2", assigned: true, assignedToYou: true, actions: ["controller-ack"],
  };
  const next: SupportReview = { site: "a", reviewRevision: "review-2", items: [claimed] };
  assert.equal(supportMutationAccepted(previous, command, next), true);
  assert.equal(supportMutationAccepted(previous, command, previous), false);
  assert.equal(supportMutationAccepted(previous, command, {
    ...next, items: [{ ...claimed, actions: ["controller-ack"], revision: "r1", assigned: false, assignedToYou: false }],
  }), false);
  assert.equal(supportMutationAccepted(previous, command, {
    ...next, items: [{ ...claimed, hostAcknowledged: true }],
  }), false);
  assert.equal(supportMutationAccepted(previous, command, { ...next, site: "b", items: [claimed] }), false);
  assert.equal(supportMutationAccepted(previous, command, {
    ...next, items: [{ ...claimed, site: "b" }],
  }), false);
  assert.equal(supportMutationAccepted(previous, command, { ...next, items: [] }), false);
  assert.equal(supportMutationAccepted(previous, command, {
    ...next, items: [{ ...claimed, generation: 3 }],
  }), false);
});

test("quality authority applies only to the active session and its current operator", () => {
  const now = 1_800_000_000_000;
  const principal = { operatorId: "op-1" };
  const authority: SessionQualityAuthority = {
    principal, assignmentId: "assign-1", sessionId: "session-1", expiresAt: now + 30_000,
  };
  const active = { id: "session-1", state: "active" as const };
  assert.equal(advisorQualityAuthority(authority, active, "op-1", now), authority);
  assert.equal(advisorQualityAuthority(authority, active, "op-2", now), null);
  assert.equal(advisorQualityAuthority(authority, { id: "session-1", state: "terminated" }, "op-1", now), null);
  assert.equal(advisorQualityAuthority(authority, { id: "session-1", state: "pending" }, "op-1", now), null);
  assert.equal(advisorQualityAuthority(authority, active, "op-1", now + 30_000), null);
  assert.equal(advisorQualityAuthority({ ...authority, sessionId: "session-2" }, active, "op-1", now), null);
  assert.equal(advisorQualityAuthority(null, active, "op-1", now), null);
});

test("measured quality is fresh-only and stays separate from configured targets", () => {
  const now = 1_800_000_000_000;
  const authority: SessionQualityAuthority = {
    principal: { operatorId: "op-1" }, assignmentId: "assign-1",
    sessionId: "session-1", expiresAt: now + 30_000,
  };
  const observedAt = now - 1_000;
  const sample = { observedAt, rttMs: 80, lossPermille: 5, codec: "h264" };
  assert.deepEqual(advisorQualityView(authority, sample, now), {
    applies: true, measured: sample, observedAtIso: new Date(observedAt).toISOString(),
  });
  assert.deepEqual(advisorQualityView(authority, { ...sample, observedAt: now - 15_000 }, now), {
    applies: true, measured: null, observedAtIso: null,
  });
  assert.deepEqual(advisorQualityView(authority, { ...sample, observedAt: now + 1 }, now), {
    applies: true, measured: null, observedAtIso: null,
  });
  assert.deepEqual(advisorQualityView(null, sample, now), {
    applies: false, measured: null, observedAtIso: null,
  });
  const target = advisorQualityTarget({
    fps: 30, bitrateKbps: 8000, maxShort: 1080, adaptive: true, codec: "h264",
  });
  assert.deepEqual(target, { fps: 30, bitrateKbps: 8000, maxShort: 1080, adaptive: true, codec: "h264" });
  assert.equal(advisorQualityTarget({ fps: 0, bitrateKbps: 8000, maxShort: 0, adaptive: false, codec: "h264" }), null);
  assert.equal(advisorQualityTarget({ fps: 30, bitrateKbps: -1, maxShort: 0, adaptive: false, codec: "h264" }), null);
  assert.equal(advisorQualityTarget({
    fps: 30, bitrateKbps: 8000, maxShort: 0, adaptive: false, codec: "vp9" as never,
  }), null);
  assert.equal(advisorQualityTarget(null), null);
});

test("codec observation view uses current-scope evidence and allowed labels", () => {
  const observation = {
    scopeRevision: 4, deviceId: "test-codec-a", generation: 2,
    evidence: { codec: "av1", supported: true, failureCategory: null },
  };
  assert.deepEqual(advisorCodecView(observation, 4, "test-codec-a"), {
    deviceId: "test-codec-a", generation: 2, codec: "AV1",
    supported: true, failureCategory: null, evidence: "supported",
  });
  assert.deepEqual(advisorCodecView({ ...observation, evidence: null }, 4, "test-codec-a"), {
    deviceId: "test-codec-a", generation: 2, codec: null,
    supported: null, failureCategory: null, evidence: "unreported",
  });
  assert.deepEqual(advisorCodecView({
    ...observation, evidence: { codec: "h265", supported: false, failureCategory: "decoderMissing" },
  }, 4, "test-codec-a"), {
    deviceId: "test-codec-a", generation: 2, codec: "H.265 / HEVC",
    supported: false, failureCategory: "decoderMissing", evidence: "unsupported",
  });
  assert.equal(advisorCodecView(observation, 5, "test-codec-a"), null);
  assert.equal(advisorCodecView(observation, 4, "test-codec-b"), null);
});

test("session detail summary keeps termination state and locale mapping", () => {
  const active = advisorSessionView({
    id: "fixture-relay", siteId: "west", transport: "relay", state: "active",
  }, "ko");
  assert.equal(active.active, true);
  assert.equal(active.transport, "중계 연결");
  assert.equal(active.status, "활성");
  const pending = advisorSessionView({
    id: "fixture-relay", siteId: "west", transport: "direct", state: "pending",
    reason: "awaiting-host", cleanup: { input: "pending", transfer: "pending", grant: "pending" },
  }, "en");
  assert.equal(pending.active, false);
  assert.equal(pending.status, "Pending");
  assert.equal(pending.cleanup?.length, 3);
});

test("advisor detail wiring reuses actual quality and codec components without preview calls", () => {
  const component = (name: string) =>
    readFileSync(new URL(`../src/components/management/${name}`, import.meta.url), "utf8");
  const dashboard = component("SupportDashboard.tsx");
  const queue = component("SupportQueue.tsx");
  const detail = component("SupportSessionDetail.tsx");
  const hub = readFileSync(new URL("../src/components/SupportHub.tsx", import.meta.url), "utf8");

  assert.match(dashboard, /import \{ SupportSessionDetail \} from "\.\/SupportSessionDetail\.tsx"/);
  assert.match(dashboard, /<SupportSessionDetail/);
  assert.match(dashboard, /detail\.quality\?\.\(detailItem\)/);
  assert.match(dashboard, /detail\.codec\?\.\(detailItem\)/);
  assert.match(detail, /import \{ SessionQuality \} from "\.\/SessionQuality\.tsx"/);
  assert.match(detail, /import \{ CodecObservation \} from "\.\/CodecObservation\.tsx"/);
  assert.match(detail, /<SessionQuality/);
  assert.match(detail, /<CodecObservation/);
  assert.match(queue, /advisorQueueView/);
  assert.match(queue, /supportMutationAccepted/);
  assert.match(queue, /data-phase/);
  assert.doesNotMatch(hub, /support-list|support-stop|supportApi/);
});
