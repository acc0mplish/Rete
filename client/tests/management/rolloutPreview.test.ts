import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type * as BulkView from "../../src/components/management/BulkPreflight.tsx";
import type * as PreviewView from "../../src/components/management/RolloutPreview.tsx";
import type { BulkPreflightPage } from "../../src/components/management/contracts.ts";
import type { RolloutPlan } from "../../src/components/management/rolloutPlan.ts";

let vite: ViteDevServer | undefined;
let bulk: typeof BulkView;
let preview: typeof PreviewView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  bulk = await vite.ssrLoadModule("/src/components/management/BulkPreflight.tsx") as typeof BulkView;
  preview = await vite.ssrLoadModule("/src/components/management/RolloutPreview.tsx") as typeof PreviewView;
});

after(async () => {
  await vite?.close();
});

const asOf = "2026-12-27T00:30:00.123Z";
const page: BulkPreflightPage = {
  scopeRevision: "scope-1", asOf,
  items: [{
    id: "excluded", generation: 1, os: "unknown", status: "never", preflight: null,
    versionEvidence: { source: "unreported", version: null, target: null, state: "unknown", receivedAt: null },
  }],
};

test("shows a collapsed review only when every result has version evidence", () => {
  const plain = { id: "plain", generation: 1, os: "unknown", status: "never", preflight: null } as const;
  for (const items of [[], [plain], [...page.items, plain]]) {
    const html = renderToStaticMarkup(createElement(bulk.BulkPreflightResults, { page: { ...page, items } }));
    assert.doesNotMatch(html, /data-testid="rollout-toggle"/);
  }
  const html = renderToStaticMarkup(createElement(bulk.BulkPreflightResults, { page }));
  assert.match(html, /data-testid="rollout-toggle" aria-expanded="false"/);
  assert.doesNotMatch(html, /data-testid="rollout-(summary|row)"/);
});

test("renders the fixed KST summary, stage counts, and candidate and exclusion details in SSR", () => {
  const plan: RolloutPlan = {
    asOf, total: 4, excluded: [{ id: "excluded", generation: 1, reason: "never", index: 3 }],
    groups: [{
      os: "macos", arch: "arm64", target: "2.0.0",
      stages: [
        [{ id: "pilot", generation: 2, version: "1.0.0", index: 0 }],
        [{ id: "later-1", generation: 1, version: "1.1.0", index: 1 }],
        [{ id: "later-2", generation: 1, version: "1.2.0", index: 2 }],
      ],
    }],
  };
  const html = renderToStaticMarkup(createElement(preview.RolloutPreviewResults, { plan }));
  assert.match(html, /2026\. 12\. 27\. 9:30:00 KST/);
  assert.match(html, /전체 4대 · 후보 3대 · 제외 1대 · 그룹 1개/);
  assert.match(html, /data-testid="rollout-group".*시험군 1대 · 후속 1단계 1대 · 후속 2단계 1대/);
  assert.equal([...html.matchAll(/data-testid="rollout-row"/g)].length, 4);
  assert.match(html, /실제 설치본.*활성 세션.*자동 확대/);
  assert.match(html, /저장하거나 실행하지 않는 초안/);
});

test("shows exclusions for an empty candidate set and refuses an invalid draft", () => {
  const empty = renderToStaticMarkup(createElement(preview.RolloutPreviewResults, {
    plan: { asOf, total: 1, excluded: [{ id: "excluded", generation: 1, reason: "never", index: 0 }], groups: [] },
  }));
  assert.match(empty, /시험군 후보가 없습니다/);
  assert.match(empty, /data-testid="rollout-row"/);
  assert.doesNotMatch(empty, /data-testid="rollout-group"/);

  const invalid = renderToStaticMarkup(createElement(preview.RolloutPreviewResults, { plan: null }));
  assert.match(invalid, /role="alert".*설치 전 점검을 다시 조회/);
  assert.doesNotMatch(invalid, /data-testid="rollout-(group|row)"/);
});
