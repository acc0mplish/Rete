import assert from "node:assert/strict";
import test from "node:test";
import {
  describeTermination, describeTerminationPair, type SupportTerminationProjection, type SupportTerminationRow,
} from "../../management/supportTermination.ts";

test("active sessions distinguish direct and relay without a cleanup claim", () => {
  const row = { id: "session", siteId: "site", state: "active", transport: "direct" } as const;
  const direct = describeTermination(row, "en");
  assert.equal(direct.transport, "Direct");
  assert.equal(direct.status, "Active");
  assert.equal(direct.cleanup, undefined);
  assert.equal(describeTermination({ ...row, transport: "relay" }, "ko").transport, "중계 연결");
});

test("pending and terminated labels expose individual evidence in both languages", () => {
  const row: SupportTerminationRow = {
    id: "relay", siteId: "site", transport: "relay", state: "unreached", reason: "host-unavailable",
    cleanup: { input: "confirmed", transfer: "pending", grant: "pending" },
  };
  assert.equal(describeTermination(row, "en").reason, "Host unavailable");
  const ko = describeTermination(row, "ko");
  assert.equal(ko.status, "대기");
  assert.equal(ko.reconnect, "재접속 차단");
  assert.deepEqual(ko.cleanup?.map(({ status }) => status), ["확인됨", "대기", "대기"]);
  assert.equal(describeTermination({
    ...row, state: "terminated", reason: "confirmed",
    cleanup: { input: "confirmed", transfer: "confirmed", grant: "confirmed" },
  }, "en").status, "Terminated");
});

for (const transport of ["direct", "relay"] as const) {
  test(`${transport} host and operator display the same stop ID and observed reason`, () => {
    const host: SupportTerminationProjection = {
      id: "session", stopId: "stop", siteId: "site", transport,
      state: "unreached", reason: "host-unavailable",
      cleanup: { input: "pending", transfer: "pending", grant: "pending" },
    };
    const operator = { ...host, cleanup: { ...host.cleanup } };
    const offline = describeTerminationPair(host, operator, "en");
    assert.equal(offline?.stopId, "stop");
    assert.equal(offline?.host.status, "Pending");
    assert.equal(offline?.operator.reason, "Host unavailable");
    assert.deepEqual(offline?.host, offline?.operator);
    const stopped: SupportTerminationProjection = {
      ...host, state: "terminated", reason: "confirmed",
      cleanup: { input: "confirmed", transfer: "confirmed", grant: "confirmed" },
    };
    assert.equal(describeTerminationPair(host, stopped, "en"), null);
    assert.equal(describeTerminationPair(stopped, { ...stopped, stopId: "other" }, "en"), null);
    const verified = describeTerminationPair(stopped, { ...stopped }, "en");
    assert.equal(verified?.host.status, "Terminated");
    assert.equal(verified?.operator.reason, "Confirmed");
  });
}
