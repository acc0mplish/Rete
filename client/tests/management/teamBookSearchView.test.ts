import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { TeamBookSearch as SearchView } from "../../src/components/management/TeamBookSearch.tsx";
import type { TeamBookPage } from "../../src/components/management/contracts.ts";

let vite: ViteDevServer | undefined;
let TeamBookSearch: typeof SearchView;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ TeamBookSearch } = await vite.ssrLoadModule("/src/components/management/TeamBookSearch.tsx"));
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-28T16:00:00.000Z";
const rows: TeamBookPage["items"] = Array.from({ length: 11 }, (_, index) => ({
  id: `synthetic-device-${String(Math.max(1, index)).padStart(2, "0")}`,
  teamId: index === 1 ? "synthetic-team-b" : "synthetic-team-a",
  teamLabel: "합성 공용 팀",
  siteId: index === 1 ? "synthetic-site-b" : "synthetic-site-a",
  generation: 27,
  expiresAt: [
    "2026-12-28T16:05:00.000Z",
    "2026-12-28T16:15:00.000Z",
  ][index] ?? "2026-12-28T16:16:00.000Z",
  grantId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
}));

function render(items: TeamBookPage["items"] = rows) {
  return renderToStaticMarkup(createElement(TeamBookSearch, { rows: items, asOf }));
}

test("renders ten of eleven shares with a more button and full result counts", () => {
  const html = render();
  assert.equal([...html.matchAll(/data-testid="team-book-row"/g)].length, 10);
  assert.match(html, /synthetic-device-09/);
  assert.doesNotMatch(html, /synthetic-device-10/);
  assert.match(html, /<button\b[^>]*data-testid="team-book-more"/);
  assert.doesNotMatch(render(rows.slice(0, 10)), /data-testid="team-book-more"/);

  const summary = html.match(/<([a-z]+)\b(?=[^>]*data-testid="team-book-summary")(?=[^>]*role="status")[^>]*>(.*?)<\/\1>/s);
  assert.ok(summary);
  const counts = summary[2].replace(/<[^>]+>/g, "");
  assert.match(counts, /전체 공유\s+11건/);
  assert.match(counts, /일치 공유\s+11건/);
  assert.match(counts, /고유 기기\s+10대/);
  assert.match(counts, /만료 예정\s+2건/);
});

test("distinguishes same-name teams and keeps the visible share fields read-only", () => {
  const html = render();
  for (const id of ["synthetic-team-a", "synthetic-team-b"]) {
    assert.match(html, new RegExp(`<option[^>]*value="${id}"[^>]*>합성 공용 팀 \\(${id}\\)</option>`));
  }
  assert.match(html, /synthetic-site-a/);
  assert.match(html, /synthetic-site-b/);
  assert.match(html, /세대\s+27/);
  for (const row of rows) assert.ok(!html.includes(row.grantId));
  assert.doesNotMatch(html, /grantId|team-book-(?:share|revoke|confirm)|<button\b[^>]*type="submit"|>\s*(?:공유|회수|편집|저장)\s*<\/button>/);
});

test("renders coverage choices and counts a team share beyond the first page", () => {
  const laterShare = {
    ...rows[0],
    teamId: "synthetic-team-c",
    teamLabel: "합성 추가 팀",
    expiresAt: "2026-12-28T16:30:00.000Z",
    grantId: rows[10].grantId,
  };
  const items = [...rows.slice(0, 10), laterShare];
  const html = render(items);
  assert.match(html, /같은 사업장·기기·세대에서 필터 적용 전에 열람 가능한 공유만 집계/);
  const coverage = html.match(/<select\b[^>]*data-testid="team-book-coverage"[^>]*>(.*?)<\/select>/s);
  assert.ok(coverage);
  assert.deepEqual(
    [...coverage[1].matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>([^<]*)<\/option>/g)]
      .map(([, value, label]) => [value, label]),
    [["", "전체"], ["single", "한 팀"], ["multiple", "여러 팀"]],
  );

  const visibleRows = [...html.matchAll(/<li\b[^>]*data-testid="team-book-row"[^>]*>(.*?)<\/li>/gs)];
  assert.equal(visibleRows.length, 10);
  assert.match(html, /data-testid="team-book-more"/);
  assert.match(visibleRows[0][1], /synthetic-team-a/);
  assert.match(visibleRows[0][1], /조회 범위 내\s+2개 팀/);
  assert.match(visibleRows[1][1], /synthetic-site-b/);
  assert.match(visibleRows[1][1], /조회 범위 내\s+1개 팀/);
  for (const [, row] of visibleRows) assert.doesNotMatch(row, /synthetic-team-c/);
  for (const { grantId } of items) assert.ok(!html.includes(grantId));
});

test("renders KST reference and expiry times and marks shares due within fifteen minutes", () => {
  const html = render();
  assert.match(html, /<time date[Tt]ime="2026-12-28T16:00:00\.000Z">[^<]*29\.[^<]*\b0?1:00:00 KST<\/time>/);
  assert.match(html, /<time date[Tt]ime="2026-12-28T16:05:00\.000Z">[^<]*29\.[^<]*\b0?1:05:00 KST<\/time>/);
  const markupRows = [...html.matchAll(/<li\b[^>]*data-testid="team-book-row"[^>]*>(.*?)<\/li>/gs)];
  assert.equal(markupRows.length, 10);
  for (const row of markupRows.slice(0, 2)) assert.match(row[1], /만료 예정/);
  for (const row of markupRows.slice(2)) assert.doesNotMatch(row[1], /만료 예정/);
});

test("renders an empty address book without rows or pagination", () => {
  const html = render([]);
  assert.match(html, /공유된 기기가 없습니다/);
  assert.doesNotMatch(html, /data-testid="team-book-(?:row|more)"/);
});
