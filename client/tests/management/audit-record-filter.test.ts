import assert from "node:assert/strict";
import { test } from "node:test";
import {
  auditEventDescription, auditFilterOptions, defaultAuditFilters, filterAuditRecords,
} from "../../management/auditRecordFilter.ts";
import { lastDayAuditQuery, matchedAuditExport, parseAuditPreview } from "../../management/auditPreview.ts";

const query = lastDayAuditQuery("fixture-device", 2, 86_400_001);
const base = { source: "device", receivedAt: query.from, timestamp: 0 };
const preview = parseAuditPreview({
  previewId: "00000000-0000-4000-8000-000000000001",
  rows: [
    { ...base, sequence: 1, event: 7, module: "ui.branding", reason: 6 },
    { ...base, sequence: 2, event: 7, module: "ui.branding", reason: 7 },
    { ...base, sequence: 4, event: 9, module: "", reason: 255 },
  ],
}, query);
assert.ok(preview);
const { rows } = preview;

test("filters approved records by exact intersecting values and preserves order and export", () => {
  assert.deepEqual(filterAuditRecords(rows, defaultAuditFilters), rows);
  assert.deepEqual(filterAuditRecords(rows, { ...defaultAuditFilters, event: "7" }), rows.slice(0, 2));
  assert.deepEqual(filterAuditRecords(rows, { event: "7", module: "ui.branding", reason: "7" }), [rows[1]]);
  assert.deepEqual(filterAuditRecords(rows, { ...defaultAuditFilters, module: "" }), [rows[2]]);
  assert.deepEqual(filterAuditRecords(rows, { ...defaultAuditFilters, reason: "255" }), [rows[2]]);
  assert.deepEqual(filterAuditRecords(rows, { ...defaultAuditFilters, module: "", reason: "7" }), []);
  assert.deepEqual(filterAuditRecords(rows, { ...defaultAuditFilters, module: "branding" }), []);
  const fullExport = { version: 1, rows };
  assert.equal(matchedAuditExport(fullExport, preview, query), JSON.stringify(fullExport));
});

test("derives distinct choices from approved records and describes only matching event values", () => {
  assert.deepEqual(auditFilterOptions(rows, "event"), [
    { value: "7", label: "7 · 제품 사용 권한 오류" },
    { value: "9", label: "9 · 미확인 연결 협상" },
  ]);
  assert.deepEqual(auditFilterOptions(rows, "module"), [
    { value: "ui.branding", label: "ui.branding" }, { value: "", label: "없음" },
  ]);
  assert.deepEqual(auditFilterOptions([], "reason"), []);
  assert.equal(auditEventDescription({ ...rows[0], module: "terminal" }), undefined);
  assert.equal(auditEventDescription({ ...rows[0], reason: 4 }), undefined);
  assert.equal(auditEventDescription({ ...rows[0], event: 10 }), undefined);
});

test("categorizes approved events with exact summary modules and intersects existing filters", () => {
  const events = [
    [0, "terminal", 255], [1, "terminal", 255],
    [8, "files.manager", 255], [8, "net.port-forward", 255], [8, "terminal", 255],
    [2, "files.manager", 5], [6, "", 255], [7, "ui.branding", 7], [9, "", 255],
    [3, "", 255], [4, "files.manager", 255], [5, "net.port-forward", 255],
  ] as const;
  const categorized = parseAuditPreview({
    previewId: preview.previewId,
    rows: events.map(([event, module, reason], index) => ({
      ...base, sequence: index + 1, event, module, reason,
    })),
  }, query);
  assert.ok(categorized);
  const select = (category: string, filters = defaultAuditFilters) =>
    filterAuditRecords(categorized.rows, filters, category).map(row => row.sequence);
  assert.deepEqual(select("session"), [1, 2]);
  assert.deepEqual(select("file"), [3]);
  assert.deepEqual(select("port"), [4]);
  assert.deepEqual(select("security"), [6, 7, 8, 9]);
  assert.deepEqual(select("security", { ...defaultAuditFilters, module: "", reason: "255" }), [7, 9]);
  assert.deepEqual(select("file", { ...defaultAuditFilters, event: "2" }), []);
  assert.deepEqual(select("unknown"), []);
  const fullExport = { version: 1, rows: categorized.rows };
  assert.equal(matchedAuditExport(fullExport, categorized, query), JSON.stringify(fullExport));
});
