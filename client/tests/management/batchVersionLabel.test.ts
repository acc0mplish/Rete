import { test } from "node:test";
import assert from "node:assert/strict";
import { batchVersionLabel } from "../../src/components/management/batchVersionLabel.ts";

type Report = {
  os: "linux" | "windows";
  version: string;
  sequence: number;
  receivedAt: string;
};

type Row = {
  id: string;
  baselineSequence: number | null;
  baseline: Report | null;
  latest: Report | null;
};

function report(overrides: Partial<Report> = {}): Report {
  return {
    os: "linux",
    version: "1.0.0",
    sequence: 1,
    receivedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function row(overrides: Partial<Row> = {}): Row {
  return {
    id: "device-1",
    baselineSequence: 1,
    baseline: report(),
    latest: report({ sequence: 2 }),
    ...overrides,
  };
}

test("baselineSequence null takes priority over every other condition", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baselineSequence: null,
        baseline: null,
        latest: null,
      }),
    ),
    "개별 확인 제외",
  );
  assert.equal(
    batchVersionLabel(
      row({
        baselineSequence: null,
        baseline: report({ os: "linux", version: "1.0.0", sequence: 1 }),
        latest: report({ os: "windows", version: "2.0.0", sequence: 2 }),
      }),
    ),
    "개별 확인 제외",
  );
});

test("latest null takes priority over a missing baseline", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baseline: null,
        latest: null,
      }),
    ),
    "최신 보고 없음",
  );
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report(),
        latest: null,
      }),
    ),
    "최신 보고 없음",
  );
});

test("baseline null is reported when a latest report exists", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baseline: null,
        latest: report({ sequence: 5 }),
      }),
    ),
    "기준 보고 없음",
  );
});

test("unchanged sequence means there is no new report, even if other fields differ", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "linux", version: "1.0.0", sequence: 3 }),
        latest: report({ os: "windows", version: "2.0.0", sequence: 3 }),
      }),
    ),
    "새 보고 없음",
  );
});

test("an OS change is reported before a version change", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "linux", version: "1.0.0", sequence: 1 }),
        latest: report({ os: "windows", version: "2.0.0", sequence: 2 }),
      }),
    ),
    "OS 변경",
  );
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "windows", version: "1.0.0", sequence: 4 }),
        latest: report({ os: "linux", version: "1.0.0", sequence: 5 }),
      }),
    ),
    "OS 변경",
  );
});

test("a version change is reported when the OS is unchanged", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "linux", version: "1.0.0", sequence: 1 }),
        latest: report({ os: "linux", version: "1.0.1", sequence: 2 }),
      }),
    ),
    "버전 변경",
  );
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "windows", version: "2.0.0", sequence: 7 }),
        latest: report({ os: "windows", version: "1.9.9", sequence: 8 }),
      }),
    ),
    "버전 변경",
  );
});

test("identical OS and version with a newer sequence is unchanged", () => {
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "linux", version: "1.2.3", sequence: 10 }),
        latest: report({ os: "linux", version: "1.2.3", sequence: 11 }),
      }),
    ),
    "버전 동일",
  );
  assert.equal(
    batchVersionLabel(
      row({
        baseline: report({ os: "windows", version: "9.0.0", sequence: 1 }),
        latest: report({ os: "windows", version: "9.0.0", sequence: 99 }),
      }),
    ),
    "버전 동일",
  );
});

test("row id and receivedAt timestamps do not affect the label", () => {
  assert.equal(
    batchVersionLabel({
      id: "another-device",
      baselineSequence: 20,
      baseline: report({
        os: "windows",
        version: "4.5.6",
        sequence: 20,
        receivedAt: "2025-12-01T08:00:00.000Z",
      }),
      latest: report({
        os: "windows",
        version: "4.5.6",
        sequence: 21,
        receivedAt: "2026-12-31T23:59:59.000Z",
      }),
    }),
    "버전 동일",
  );
});
