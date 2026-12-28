import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AssetReadRow } from "../../src/components/management/assetBatchRead.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let review: typeof import("../../src/components/management/assetReceiptReview.ts");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  review = await vite.ssrLoadModule("/src/components/management/assetReceiptReview.ts") as typeof review;
});

after(async () => { await vite?.close(); });

const receivedAt = "2026-12-28T03:34:56.000Z";
const active = {
  kind: "active",
  siteId: "site",
  name: "asset",
  generation: 3,
  event: "replaced",
  recordedAt: receivedAt,
  lastReportAt: receivedAt,
  suspended: false,
  collectionOutage: false,
} satisfies AssetRecord;
const received = { ...active, firstReceipt: { generation: 3, sequence: 1, receivedAt } };
const waiting = { ...active, firstReceipt: null, lastReportAt: null };
const unknown = { ...active, firstReceipt: null };

function reason(record: AssetRecord | null, expected: number | null = 3) {
  const row: AssetReadRow = { id: "asset", record, expected, asOf: receivedAt };
  return review.receiptReviewReason(row);
}

test("prioritizes inactive status over expected generation", () => {
  const planned = { kind: "planned", siteId: active.siteId, name: active.name } satisfies AssetRecord;
  const retired = {
    kind: "retired", siteId: active.siteId, generation: 3, retiredAt: receivedAt,
  } satisfies AssetRecord;
  for (const expected of [null, 4]) {
    assert.equal(reason(null, expected), "조회 기록 없음");
    assert.equal(reason(planned, expected), "설치 예정");
    assert.equal(reason(retired, expected), "퇴역");
  }
});

test("prioritizes generation comparison over active receipt status", () => {
  for (const record of [received, waiting, unknown]) {
    assert.equal(reason(record, null), "기대 세대 미입력");
    for (const expected of [2, 4]) {
      assert.equal(reason(record, expected), "등록 세대 불일치");
    }
  }
});

test("distinguishes waiting from missing evidence for the expected generation", () => {
  assert.equal(reason(waiting), "첫 보고 대기");
  assert.equal(reason(unknown), "첫 수신 근거 없음");
  assert.equal(reason({ ...active, lastReportAt: null }), "첫 수신 근거 없음");
});

test("excludes matching first receipts during normal reporting, suspension, and collection outage", () => {
  assert.equal(reason(received), null);
  assert.equal(reason({ ...received, suspended: true }), null);
  assert.equal(reason({ ...received, collectionOutage: true }), null);
});
