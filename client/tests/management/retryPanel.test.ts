import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { RetryPlan } from "../../src/components/management/prepareWatchRetry.ts";

const plan: RetryPlan = {
  parentId: "10000000-0000-4000-8000-000000000001",
  body: {
    operationId: "10000000-0000-4000-8000-000000000002",
    snapshotHash: "a".repeat(64),
    asOf: "2026-12-28T00:00:00.000Z",
    targets: [
      {
        id: "synthetic-device-one",
        generation: 2,
        watchId: "10000000-0000-4000-8000-000000000003",
        state: "expired",
        status: "delayed",
        lastSequence: 7,
      },
      {
        id: "synthetic-device-two",
        generation: 3,
        watchId: "10000000-0000-4000-8000-000000000004",
        state: "interrupted",
        status: "never-reported",
        lastSequence: null,
      },
    ],
  },
};

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => vite.close());

const { RetryPanel } = await vite.ssrLoadModule("/src/components/management/RetryPanel.tsx") as
  typeof import("../../src/components/management/RetryPanel.tsx");
const { RetryNotice } = await vite.ssrLoadModule("/src/components/management/RetryNotice.tsx") as
  typeof import("../../src/components/management/RetryNotice.tsx");

function visibleText(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

test("retry panel offers preparation before exposing confirmation controls", () => {
  const html = renderToStaticMarkup(createElement(RetryPanel, {
    plan,
    onStart: () => assert.fail("SSR must not start a retry"),
  }));

  assert.match(html, /class="[^"]*\brm-watch-retry\b/);
  const prepare = html.match(/<button\b[^>]*data-testid="batch-retry-prepare"[^>]*>/)?.[0];
  assert.ok(prepare);
  assert.match(prepare, /\btype="button"/);
  assert.doesNotMatch(prepare, /\bdisabled\b/);
  assert.doesNotMatch(html, /data-testid="batch-retry-(?:confirm|cancel)"/);
  assert.match(visibleText(html), /2대 정기 보고 재확인/);
});

const noticeCases = [
  { kind: "unknown", guidance: [/작업 조회/, /자동(?:으로)?\s*재전송[^.]*?(?:않|없)/] },
  {
    kind: "rejected",
    guidance: [
      /원작업[^.]*후속 점검[^.]*(?:재대조|다시 대조)/,
      /설치본[^.]*시도[^.]*결과[^.]*확인[^.]*재확인[^.]*차단/,
      /현장 저널[^.]*보고 순번[^.]*수동[^.]*대조/,
    ],
  },
  { kind: "started", guidance: [/서버[^.]*대기 작업[^.]*생성/, /수신[^.]*보장[^.]*(?:않|아니|없)/] },
] as const;

for (const { kind, guidance } of noticeCases) {
  test(`retry notice shows both operation IDs and ${kind} guidance without retrying`, (t) => {
    const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("SSR must not send a request"));
    const { parentId, body: { operationId } } = plan;
    const html = renderToStaticMarkup(createElement(RetryNotice, { parentId, operationId, kind }));
    const content = visibleText(html);

    assert.match(html, /data-testid="batch-retry-notice"/);
    assert.match(html, /class="[^"]*\brm-watch-retry\b/);
    assert.match(html, /role="status"/);
    assert.ok(content.includes(parentId));
    assert.ok(content.includes(operationId));
    for (const message of guidance) assert.match(content, message);
    for (const other of noticeCases) {
      if (other.kind !== kind) {
        for (const message of other.guidance) assert.doesNotMatch(content, message);
      }
    }
    assert.doesNotMatch(html, /<(?:button|form|input)\b/);
    assert.equal(fetch.mock.callCount(), 0);
  });
}
