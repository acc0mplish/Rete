import assert from "node:assert/strict";
import { test } from "node:test";
import { currentSoftwareDetail, softwareQuery, type SoftwareDetail } from "../../management/softwareInventory.ts";

test("builds an exact synthetic product and version query, or an unfiltered query", () => {
  assert.deepEqual(softwareQuery("", ""), {});
  assert.deepEqual(softwareQuery("test-editor", "12.2.0"), { productId: "test-editor", version: "12.2.0" });
  for (const [product, version] of [
    ["", "1"], ["test-editor", ""], ["live-editor", "1"], ["test-editor", "01"],
    ["test-editor", "1\n"], ["test-editor\n", "1"], ["test-editor", "/path"],
  ]) assert.equal(softwareQuery(product, version), null);
});

test("accepts current-scope detail and suppresses stale, misbound and inconsistent details", () => {
  const deviceId = "test-device";
  const row: SoftwareDetail = {
    deviceId, status: "reported",
    snapshot: {
      deviceId, generation: 1, observedAt: 100, software: [], os: "linux", arch: "arm64",
      memoryBand: "8-to-16-gib",
    },
  };
  const response = { row, scopeRevision: 2 };
  assert.equal(currentSoftwareDetail(response, 2, deviceId), row);
  assert.equal(currentSoftwareDetail(response, 3, deviceId), null);
  assert.equal(currentSoftwareDetail(response, 2, "test-other"), null);
  for (const candidate of [
    { ...row, snapshot: null },
    { ...row, status: "rejected" } as const,
    { ...row, snapshot: { ...row.snapshot!, deviceId: "test-other" } },
    null,
  ]) assert.equal(currentSoftwareDetail({ ...response, row: candidate }, 2, deviceId), null);
  const unreported = { deviceId, status: "unreported", snapshot: null } as const;
  assert.equal(currentSoftwareDetail({ ...response, row: unreported }, 2, deviceId), unreported);
});
