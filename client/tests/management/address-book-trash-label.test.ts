import assert from "node:assert/strict";
import test from "node:test";
import { addressBookTrashRows, sameAddressBookReview } from "../../management/addressBookTrash.ts";

const row = {
  relayId: "relay-a", code: "1234", binding: "10000000-0000-4000-8000-000000000001",
  siteId: "west", groupId: null, generation: 1, scopeEpoch: 2, editVersion: "a".repeat(64),
  recoverUntil: 200, session: "Private Name",
};
const other = { ...row, code: "RemoteKey", controls: "Remote Access", recoverUntil: 100 };

for (const alias of [
  "Remote Access", "Remote Key", "Private Name", "Account Name", "Desk 42", "Unknown Name",
  "5678", "Desk 5678", "Desk 5-6 7_8", "５６.７８", "Desk 5\u200b678", "12/34", "Desk ٥٦٧٨",
]) {
  test(`local numbers survive expiry and removal without revealing ${alias}`, () => {
    const scope = {
      accountInstance: "Account Name", organizationId: "fixture-org", memberId: "admin",
      scopeRevision: "current", siteIds: ["west"],
    };
    const approved = { ...row, alias };
    const verifiedLabels = new WeakMap([[approved, alias]]);
    const numeric = { ...other, code: "5678" };
    const rows = (records: unknown[], now = 100) => addressBookTrashRows({ scope, records, verifiedLabels }, now);
    const [neighbor, item, third] = rows([other, approved, numeric], 99);
    assert.deepEqual([neighbor.label, item.label, third.label], ["복구 항목 #1", "복구 항목 #2", "복구 항목 #3"]);
    assert.ok(!sameAddressBookReview(neighbor.review, item.review));
    assert.ok(rows([other, approved])[0].expired);
    for (const records of [
      [approved, other, numeric], [approved, other, other], [approved, { ...other, siteId: "east" }], [approved],
    ]) {
      const [current] = rows(records);
      assert.equal(current.label, item.label);
      assert.ok(sameAddressBookReview(current.review, item.review));
      assert.ok(!JSON.stringify(current).includes(alias));
    }
    const [replacement] = addressBookTrashRows({
      scope: { ...scope, accountInstance: "next-login" }, records: [approved], verifiedLabels,
    }, 100);
    assert.equal(replacement.label, "복구 항목 #1");
    assert.ok(!sameAddressBookReview(replacement.review, item.review));
  });
}
