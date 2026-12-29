import assert from "node:assert/strict";
import { test } from "node:test";
import { supportCommand, supportStatus, type ReviewedAssignment } from "../../management/supportQueue.ts";

const item: ReviewedAssignment = {
  deviceId: "pc-1", site: "a", generation: 2, revision: "item",
  assigned: false, assignedToYou: false, controllerAcknowledged: false, hostAcknowledged: false,
  priorRevoked: false, hostConfirmedStop: false, historical: false, actions: ["claim"], events: [],
};

test("uses the reviewed item and authority revisions to form a scoped command", () => {
  const review = { site: "a", reviewRevision: "review", items: [item] };
  assert.deepEqual(supportCommand(review, item, "claim"), {
    action: "claim", site: "a", deviceId: "pc-1", generation: 2, revision: "item", authorityRevision: "review",
  });
  assert.equal(supportCommand(review, { ...item }, "claim"), null);
  assert.equal(supportCommand(review, item, "revoke"), null);
  assert.equal(supportCommand({ ...review, site: "b" }, item, "claim"), null);
});

test("host confirmation is distinct from assignment, controller acknowledgment and stop", () => {
  const assigned = { ...item, assigned: true, assignedToYou: true, controllerAcknowledged: true };
  assert.equal(supportStatus(assigned), "waiting-host");
  assert.equal(supportStatus({ ...assigned, hostAcknowledged: true }), "host-ack");
  assert.equal(supportStatus({ ...assigned, hostAcknowledged: true, historical: true }), "retired");
  assert.equal(supportStatus({ ...assigned, priorRevoked: true }), "waiting-stop");
  assert.equal(supportStatus({ ...assigned, priorRevoked: true, hostConfirmedStop: true }), "host-stop");
});
