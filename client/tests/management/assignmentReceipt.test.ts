import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { AssignmentReceipt } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/AssignmentReceiptView.tsx";

let vite: ViteDevServer | undefined;
let view: typeof View;
let resolveReceiptCheck: typeof import("../../src/components/management/ManagementShell.tsx").resolveReceiptCheck;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/AssignmentReceiptView.tsx") as typeof View;
  ({ resolveReceiptCheck } = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx"));
});

after(async () => {
  await vite?.close();
});

const operation = {
  operationId: "bc863941-3459-4c2d-a4f4-37fec816f30c",
  targetIds: ["installation-b", "installation-a"],
};
const receipt: AssignmentReceipt = {
  operationId: operation.operationId,
  completedAt: "2026-12-27T00:00:00Z",
  snapshotHash: "8ce40673d6112e0a5f0a9a31a7b6354879f05be86bc94e6d749a1aa7402c576a",
  updated: 1,
  targets: [
    { id: "installation-b", generation: 2, outcome: "unchanged" },
    { id: "installation-a", generation: 1, outcome: "updated" },
  ],
};

test("accepts only the current receipt ID and exact submitted target sequence", () => {
  assert.equal(view.matchesReceipt(operation, receipt), true);
  assert.equal(view.matchesReceipt(operation, { ...receipt, operationId: crypto.randomUUID() }), false);
  assert.equal(view.matchesReceipt(operation, { ...receipt, targets: receipt.targets.toReversed() }), false);
  assert.equal(view.matchesReceipt(operation, { ...receipt, targets: receipt.targets.slice(1) }), false);
  assert.equal(view.matchesReceipt(operation, { ...receipt, targets: [receipt.targets[0], receipt.targets[0]] }), false);
});

test("confirmed receipt survives recovery and only a lost save response requires a reload", () => {
  for (const responseLost of [true, false]) {
    const result = resolveReceiptCheck({ ...operation, responseLost }, { ok: true, data: receipt });
    assert.deepEqual(result.check, { kind: "ready", receipt });
    assert.equal(result.reload, responseLost);
  }
});

test("receipt state cannot unmount or rekey the live editor during a target refresh", () => {
  const shell = readFileSync(new URL("../../src/components/management/ManagementShell.tsx", import.meta.url), "utf8");
  const editor = shell.slice(shell.indexOf("const editor ="), shell.indexOf("const detailEditor ="));
  assert.doesNotMatch(editor, /receiptCheck/);
  assert.match(editor, /if \(!editing \|\| !targets.length\) return null/);
  assert.match(editor, /row\.editVersion/);
  assert.match(editor, /key=\{JSON\.stringify\(\[bulk \? pageKey : id, versions\]\)\}/);
  assert.match(editor, /checking=\{checkingTargets \|\| \(bulk && collecting\)\}/);
});

test("manual recovery after 503 discards the pending receipt before reloading drafts", () => {
  const shell = readFileSync(new URL("../../src/components/management/ManagementShell.tsx", import.meta.url), "utf8");
  const feedback = shell.slice(shell.indexOf("const feedback ="), shell.indexOf("다시 조회</button>"));
  assert.match(feedback, /onClick=\{\(\) => \{\s*if \(saveError === 503\) discardReceipt\(\);\s*setSaveState\(null\);\s*reloadAssignments\(\);/);
  assert.match(shell, /const discardReceipt = \(\) => \{\s*receiptRequest\.current\?\.abort\(\);\s*receiptRequest\.current = null;\s*setReceiptCheck\(null\);/);
  const completion = shell.slice(shell.indexOf("await inventory.getReceipt"), shell.indexOf("const receipt = canAssign"));
  assert.match(completion, /if \(controller\.signal\.aborted\) return;\s*receiptRequest\.current = null;/);
});

test("failed or mismatched receipt checks stay retryable without refreshing targets", () => {
  const pending = { ...operation, responseLost: true };
  for (const response of [
    null,
    { ok: false, error: { status: 404, code: "not-found" } },
    { ok: false, error: { status: 503, code: "unavailable" } },
    { ok: true, data: { ...receipt, targets: receipt.targets.toReversed() } },
  ] as const) {
    assert.deepEqual(resolveReceiptCheck(pending, response), { check: { kind: "unconfirmed" }, reload: false });
  }
});

function render(check: View.ReceiptCheck) {
  return renderToStaticMarkup(createElement(view.AssignmentReceiptView, { check, onCheck: () => {} }));
}

test("renders the submitted order and per-target outcomes without exposing the operation ID", () => {
  const html = render({ kind: "ready", receipt });
  assert.match(html, /data-testid="assignment-receipt"/);
  assert.match(html, /1대 변경 · 1대 동일/);
  assert.match(html, /data-testid="receipt-target"><th scope="row">installation-b<\/th><td>2<\/td><td>동일<\/td>/);
  assert.match(html, /data-testid="receipt-target"><th scope="row">installation-a<\/th><td>1<\/td><td>변경<\/td>/);
  assert.ok(html.indexOf("installation-b") < html.indexOf("installation-a"));
  assert.ok(!html.includes(operation.operationId));
});

test("shows the full snapshot hash, target count, and outcome counts with all selected by default", () => {
  const html = render({ kind: "ready", receipt });
  assert.match(html, /대상 2대/);
  assert.ok(html.includes(`<code data-testid="receipt-hash">${receipt.snapshotHash}</code>`));
  assert.match(html, /<label[^>]*>결과 필터<select data-testid="receipt-filter">/);
  assert.match(html, /<option value="all" selected="">전체 \(2\)<\/option>/);
  assert.match(html, /<option value="updated">변경 \(1\)<\/option>/);
  assert.match(html, /<option value="unchanged">동일 \(1\)<\/option>/);
});

test("offers an explicit check and only enables retry after an unconfirmed response", () => {
  assert.match(render({ kind: "available" }), /data-testid="check-receipt">분류 결과 확인/);
  assert.match(render({ kind: "checking" }), /data-testid="check-receipt" disabled=""/);
  const html = render({ kind: "unconfirmed" });
  assert.match(html, /분류 결과를 아직 확인하지 못했습니다/);
  assert.match(html, /data-testid="check-receipt">분류 결과 확인/);
  assert.doesNotMatch(html, /data-testid="assignment-receipt"/);
});
