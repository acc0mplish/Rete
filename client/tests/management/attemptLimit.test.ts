import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { BatchWatchPage, ReportWatchAttempt } from "../../src/components/management/contracts.ts";

const vite = await createServer({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  configFile: false,
  plugins: [react()],
  server: { middlewareMode: true, ws: false, watch: null },
  appType: "custom",
});
after(() => vite.close());

const { WatchAttempts } = await vite.ssrLoadModule("/src/components/management/WatchAttempts.tsx") as
  typeof import("../../src/components/management/WatchAttempts.tsx");
const { BatchAttemptRow, BatchAttemptSummary } = await vite.ssrLoadModule("/src/components/management/BatchAttempts.tsx") as
  typeof import("../../src/components/management/BatchAttempts.tsx");

type AttemptRow = NonNullable<BatchWatchPage["attempts"]>[number];

const asOf = "2026-12-28T01:45:01.000Z";
const watchLimit = /data-testid="watch-attempt-limit"/;
const batchLimit = /data-testid="batch-attempt-limit"/;
const button = /<button\b|role="button"/i;

function attemptHistory(count: number, latestState: ReportWatchAttempt["state"] = "expired"): ReportWatchAttempt[] {
  return Array.from({ length: count }, (_, index) => {
    const state = index === count - 1 ? latestState : "expired";
    const claimedAt = Date.parse("2026-12-28T01:00:00.000Z") + index * 15 * 60_000;
    return {
      attempt: index + 1,
      state,
      sequence: 42,
      claimedAt: new Date(claimedAt).toISOString(),
      startedAt: state === "expired" ? null : new Date(claimedAt + 1_000).toISOString(),
      expiresAt: new Date(claimedAt + 15 * 60_000).toISOString(),
    };
  });
}

test("SSR shows the watch limit only after the third lease expires", () => {
  for (const count of [1, 2, 3]) {
    const html = renderToStaticMarkup(createElement(WatchAttempts, { attempts: attemptHistory(count), asOf }));
    assert.match(html, new RegExp(`시도 ${count} · 점유 만료`));
    assert.doesNotMatch(html, button);
    if (count < 3) {
      assert.doesNotMatch(html, watchLimit);
      continue;
    }
    const limitNotice = html.match(/data-testid="watch-attempt-limit"[^>]*>([^<]*)/)?.[1] ?? "";
    assert.match(limitNotice, /3회.*한도/);
    assert.match(limitNotice, /저널.*예정 보고 순번.*수동/);
    assert.doesNotMatch(html, /결과 미확인/);
  }
});

test("SSR keeps third-attempt checking, started, and received separate from the watch limit", () => {
  const states = {
    checking: "결과 미확인",
    started: "점유 시작 응답 발급됨",
    received: "동일 순번 보고 수락됨",
  } as const;
  for (const state of ["checking", "started", "received"] as const) {
    const html = renderToStaticMarkup(createElement(WatchAttempts, { attempts: attemptHistory(3, state), asOf }));
    assert.match(html, new RegExp(`시도 3 · ${states[state]}`));
    assert.doesNotMatch(html, watchLimit);
    assert.doesNotMatch(html, button);
  }
});

test("SSR counts only qualifying devices in a mixed batch", () => {
  const otherRows: AttemptRow[] = [
    { id: "excluded", watchId: null, attempts: [] },
    { id: "unattempted", watchId: "watch-empty", attempts: [] },
    { id: "first-expired", watchId: "watch-first", attempts: attemptHistory(1) },
    { id: "second-expired", watchId: "watch-second", attempts: attemptHistory(2) },
    { id: "checking", watchId: "watch-checking", attempts: attemptHistory(3, "checking") },
    { id: "started", watchId: "watch-started", attempts: attemptHistory(3, "started") },
    { id: "received", watchId: "watch-received", attempts: attemptHistory(3, "received") },
  ];
  const withoutLimit = renderToStaticMarkup(createElement(BatchAttemptSummary, { rows: otherRows, asOf }));
  assert.doesNotMatch(withoutLimit, batchLimit);
  assert.doesNotMatch(withoutLimit, button);

  const cappedRows: AttemptRow[] = [
    { id: "third-expired-a", watchId: "watch-capped-a", attempts: attemptHistory(3) },
    { id: "third-expired-b", watchId: "watch-capped-b", attempts: attemptHistory(3) },
  ];
  const rows = [cappedRows[0], ...otherRows, cappedRows[1]];
  const summary = renderToStaticMarkup(createElement(BatchAttemptSummary, { rows, asOf }));
  assert.match(summary, /시도 조회 제외<\/dt><dd>1대/);
  assert.match(summary, /결과 미확인<\/dt><dd>1대/);
  const limitNotice = summary.match(/data-testid="batch-attempt-limit"[^>]*>([^<]*)/)?.[1] ?? "";
  assert.match(limitNotice, /2\s*대/);
  assert.match(limitNotice, /저널.*예정 보고 순번.*수동/);
  assert.doesNotMatch(summary, button);

  for (const row of rows) {
    const html = renderToStaticMarkup(createElement(BatchAttemptRow, { row, asOf }));
    assert.equal(watchLimit.test(html), cappedRows.includes(row), row.id);
    assert.doesNotMatch(html, button);
    if (row.watchId === null) assert.match(html, /설치본 시도 조회에서 제외/);
    else if (row.attempts.length === 0) assert.match(html, /설치본 시도 없음/);
  }
});
