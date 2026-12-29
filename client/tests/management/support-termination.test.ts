import assert from "node:assert/strict";
import test from "node:test";
import { describeTermination, type SupportTerminationRow } from "../../management/supportTermination.ts";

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
