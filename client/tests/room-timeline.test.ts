import assert from "node:assert/strict";
import test from "node:test";
import { roomTimelineLabels } from "../src/lib/room-events.ts";
import type { RoomTimelineEvent } from "../src/lib/room-events.ts";

const member = { viewer: 1, generation: 2 } as const;
const event: RoomTimelineEvent = {
  sequence: 3, at: 10, kind: "admission", actor: member, result: "denied",
};

test("localized results, membership generations and clock units", () => {
  const en = roomTimelineLabels("en");
  const ko = roomTimelineLabels("ko");
  assert.equal(en[event.result], "Test action denied");
  assert.equal(ko[event.result], "테스트 동작 거부");
  assert.equal(en.actor(event.actor), "Viewer 1 (join 2)");
  assert.equal(ko.actor(event.actor), "시청자 1 (가입 2)");
  assert.equal(en.actor(null), "No controller");
  assert.equal(ko.actor(null), "제어자 없음");
  assert.equal(en.time(event.at), "10 ms");
  assert.equal(ko.time(event.at), new Intl.NumberFormat("ko", {
    style: "unit", unit: "millisecond",
  }).format(10));
});
