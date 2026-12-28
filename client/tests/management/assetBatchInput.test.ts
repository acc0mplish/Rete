import assert from "node:assert/strict";
import { test } from "node:test";
import { compareAssetGeneration, parseAssetBatch } from "../../src/components/management/assetBatchInput.ts";
import type { AssetRecord } from "../../src/components/management/contracts.ts";

test("parses LF and CRLF, preserving order and case across blank lines", () => {
  const maxId = "x".repeat(64);
  assert.deepEqual(parseAssetBatch(` \t\r\n Z_9-\t 1 \r\n\n z_9-\t\n${maxId} 9007199254740991`), {
    ok: true,
    rows: [
      { id: "Z_9-", expected: 1 },
      { id: "z_9-", expected: null },
      { id: maxId, expected: Number.MAX_SAFE_INTEGER },
    ],
  });
});

test("reports the first invalid physical line", () => {
  for (const input of ["", " \t\r\n\t\n"]) {
    assert.deepEqual(parseAssetBatch(input), { ok: false, line: 1 });
  }

  for (const bad of [
    "ret-1", "ret-2 1 extra", "ret.2", "x".repeat(65), "ret-2\u00a01",
    "\v", "ret\r-2", "ret-2 0", "ret-2 01", "ret-2 +1", "ret-2 -1",
    "ret-2 1.0", "ret-2 1e2", "ret-2 0x1", "ret-2 9007199254740992",
  ]) {
    assert.deepEqual(parseAssetBatch(`ret-1\n \t\r\n${bad}\ninvalid.`), {
      ok: false,
      line: 3,
    }, JSON.stringify(bad));
  }
  assert.deepEqual(parseAssetBatch("ret-2\r"), { ok: false, line: 1 });
});

test("accepts 20, 21, and 100 IDs and reports the physical line of the 101st ID", () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: `asset-${index}`, expected: null }));
  for (const count of [20, 21, 100]) {
    const expectedRows = rows.slice(0, count);
    const input = expectedRows.map(({ id }) => id).join("\n");
    assert.deepEqual(parseAssetBatch(input), { ok: true, rows: expectedRows });
  }

  const input = rows.map(({ id }) => id).join("\n");
  assert.deepEqual(parseAssetBatch(`${input}\n \t\nasset-100`), { ok: false, line: 102 });
});

test("rejects a duplicate across the 20-ID batch boundary on its physical line", () => {
  const input = Array.from({ length: 20 }, (_, index) => `asset-${index}`).join("\n");
  assert.deepEqual(parseAssetBatch(`${input}\n \t\nasset-0 2`), { ok: false, line: 22 });
});

test("compares active and retired generations and gives omission precedence", () => {
  const time = "2026-01-01T00:00:00Z";
  const planned: AssetRecord = { kind: "planned", siteId: "site-fixture", name: "Fixture" };
  const active: AssetRecord = {
    ...planned, kind: "active", generation: 2, lastReportAt: null,
    suspended: true, collectionOutage: false, event: "registered", recordedAt: time,
  };
  const retired: AssetRecord = { kind: "retired", siteId: "site-fixture", generation: 2, retiredAt: time };

  for (const record of [null, planned, active, retired]) {
    assert.equal(compareAssetGeneration(record, null), "omitted");
  }
  for (const record of [null, planned]) {
    assert.equal(compareAssetGeneration(record, 2), "unknown");
  }
  for (const record of [active, retired]) {
    assert.equal(compareAssetGeneration(record, 2), "match");
    assert.equal(compareAssetGeneration(record, 3), "mismatch");
  }
});
