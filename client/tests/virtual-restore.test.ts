import assert from "node:assert/strict";
import { test } from "node:test";
import { virtualRestoreMessage, type VirtualRestoreReason } from "../src/lib/virtual-restore.ts";

const reasons = {
  activeSession: [/Another session/, /다른 세션/],
  staleOwnership: [/Display ownership/, /화면 소유권/],
  layoutChanged: [/could not be verified/, /확인할 수 없어/],
  displayLost: [/^The virtual display was lost during privacy mode\.$/, /^프라이버시 모드 중 가상 디스플레이 연결이 끊어졌습니다\.$/],
  driverMissing: [/driver is unavailable/, /드라이버를 사용할 수 없어/],
  pending: [/^Local display recovery is still pending\.$/, /^로컬 디스플레이 복구가 아직 완료되지 않았습니다\.$/],
} satisfies Record<VirtualRestoreReason, [RegExp, RegExp]>;

for (const [reason, [en, ko]] of Object.entries(reasons)) {
  test(`restore review distinguishes ${reason} in English and Korean`, () => {
    assert.match(virtualRestoreMessage(reason as VirtualRestoreReason, "en"), en);
    assert.match(virtualRestoreMessage(reason as VirtualRestoreReason, "ko"), ko);
  });
}
