import assert from "node:assert/strict";
import { test } from "node:test";
import { virtualRestoreMessage, type VirtualRestoreReason } from "../src/lib/virtual-restore.ts";

const reasons = {
  activeSession: [/Another session/, /다른 세션/],
  staleOwnership: [/Display ownership/, /화면 소유권/],
  layoutChanged: [/could not be verified/, /확인할 수 없어/],
  driverMissing: [/driver is unavailable/, /드라이버를 사용할 수 없어/],
} satisfies Record<VirtualRestoreReason, [RegExp, RegExp]>;

for (const [reason, [en, ko]] of Object.entries(reasons)) {
  test(`restore review distinguishes ${reason} in English and Korean`, () => {
    assert.match(virtualRestoreMessage(reason as VirtualRestoreReason, "en"), en);
    assert.match(virtualRestoreMessage(reason as VirtualRestoreReason, "ko"), ko);
  });
}
