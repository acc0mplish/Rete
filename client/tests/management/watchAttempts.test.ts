import assert from "node:assert/strict";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ReportWatchAttempt } from "../../src/components/management/contracts.ts";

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
const { ReportWatchPanel } = await vite.ssrLoadModule("/src/components/management/ReportWatchPanel.tsx") as
  typeof import("../../src/components/management/ReportWatchPanel.tsx");

const claimedAt = "2026-12-28T01:00:00.000Z";
const startedAt = "2026-12-28T01:00:01.000Z";
const expiresAt = "2026-12-28T01:01:00.000Z";
const asOf = "2026-12-28T01:01:02.000Z";

test("SSR does not offer or fetch attempts before a watch is loaded", () => {
  let requests = 0;
  const html = renderToStaticMarkup(createElement(ReportWatchPanel, {
    control: { id: "device-001", generation: 1, revision: "a".repeat(64), suspended: false, events: [] },
    inventory: { async reportWatch() { requests++; throw new Error("Unexpected request"); } },
    scopeRevision: "scope-1",
    onAccessError() {},
    onReload() {},
  }));
  assert.equal(requests, 0);
  assert.doesNotMatch(html, /data-testid="watch-attempts(?:-load)?"/);
});

test("SSR distinguishes an empty result from individual attempt states", () => {
  const empty = renderToStaticMarkup(createElement(WatchAttempts, { attempts: [], asOf }));
  assert.match(empty, /data-testid="watch-attempts"/);
  assert.match(empty, /설치본 시도 없음/);
  assert.doesNotMatch(empty, /data-testid="watch-attempt"/);
  assert.ok(empty.includes(`dateTime="${asOf}"`) && empty.includes("10:01:02 (KST)"));

  const states = {
    leased: "점유됨",
    started: "점유 시작 응답 발급됨",
    expired: "점유 만료",
    closed: "점유 종료",
    checking: "결과 미확인",
    received: "동일 순번 보고 수락됨",
  } satisfies Record<ReportWatchAttempt["state"], string>;

  for (const [state, label] of Object.entries(states) as [ReportWatchAttempt["state"], string][]) {
    const hasStart = state === "started" || state === "received";
    const html = renderToStaticMarkup(createElement(WatchAttempts, {
      attempts: [{ attempt: 1, sequence: 42, state, claimedAt, startedAt: hasStart ? startedAt : null, expiresAt }],
      asOf,
    }));
    assert.match(html, /data-testid="watch-attempt"/);
    assert.ok(html.includes(`시도 1 · ${label}`));
    assert.ok(html.includes("예정 보고 순번</dt><dd>42"));
    assert.ok(html.includes(`dateTime="${claimedAt}"`));
    assert.ok(html.includes(`dateTime="${expiresAt}"`));
    assert.equal(html.includes(`dateTime="${startedAt}"`), hasStart);
    assert.equal(html.includes("기록 없음"), !hasStart);
    assert.equal(html.includes("저널과 보고 순번을 대조"), state === "checking");
    assert.equal(html.includes("다시 실행하지 마세요"), state === "checking");
    assert.doesNotMatch(html, /<button/);
  }
});
