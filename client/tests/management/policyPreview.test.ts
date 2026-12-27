import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { DeviceRow } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { PolicyPreviewPanel, policyGroups, policyTargets } =
  await vite.ssrLoadModule("/src/components/management/PolicyPreviewPanel.tsx") as
    typeof import("../../src/components/management/PolicyPreviewPanel.tsx");

function row(index: number, siteId = "east", siteLabel = "센터"): DeviceRow {
  return {
    id: `pc-${index}`, name: "업무용 PC", alias: null, editVersion: `version-${index}`,
    site: { id: siteId, label: siteLabel },
    group: { id: `group-${siteId}`, siteId, label: "운영" },
    owner: null, os: "windows", version: "1.0", lastReportAt: null, reportState: "never-reported",
  };
}

test("정책 대상은 선택 순서와 편집 버전을 유지하며 1~100대만 허용한다", () => {
  const rows = Array.from({ length: 100 }, (_, index) => row(index));
  assert.deepEqual(policyTargets([rows[1], rows[0]]), [
    { id: "pc-1", editVersion: "version-1" },
    { id: "pc-0", editVersion: "version-0" },
  ]);
  assert.equal(policyTargets(rows)?.length, 100);
  assert.equal(policyTargets([...rows, row(100)]), null);
  assert.equal(policyTargets([]), null);
  assert.equal(policyTargets([rows[0], rows[0]]), null);
  const { editVersion: _, ...withoutVersion } = rows[0];
  assert.equal(policyTargets([withoutVersion]), null);
});

test("선택 그룹을 ID로 구분하고 사업장과 그룹 표시명이 겹치면 사업장 ID를 붙인다", () => {
  assert.deepEqual(policyGroups([
    row(0), row(1), row(2, "west"), row(3, "south", "남부 센터"), { ...row(4), group: null },
  ]), [
    { id: "group-east", label: "센터 / 운영 (east)" },
    { id: "group-west", label: "센터 / 운영 (west)" },
    { id: "group-south", label: "남부 센터 / 운영" },
  ]);
});

test("미리보기 진입점은 선택 후 표시되며 100대 초과 시 비활성화된다", () => {
  const unexpected = () => { throw new Error("render must not invoke actions"); };
  const render = (rows: DeviceRow[]) => renderToStaticMarkup(createElement(PolicyPreviewPanel, {
    rows, inventory: { previewPolicy: unexpected }, scopeRevision: "scope",
    onAccessError: unexpected, onStale: unexpected,
  }));
  assert.equal(render([]), "");
  assert.match(render([row(0)]), /data-testid="policy-open" aria-expanded="false">/);
  assert.doesNotMatch(render([row(0)]), /data-testid="policy-submit"/);
  assert.match(render(Array.from({ length: 101 }, (_, index) => row(index))),
    /data-testid="policy-open"[^>]* disabled=""/);
});
