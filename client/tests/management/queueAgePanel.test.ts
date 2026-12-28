import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Option } from "../../src/components/management/contracts.ts";
import type { QueueAge } from "../../src/components/management/queueAge.ts";

const since = "2026-12-28T00:00:00.000Z";
const revision = "f".repeat(64);

function fixture(minutes: number, index: number, label: string, affected = 2): [QueueAge, Option] {
  const site = { id: `synthetic-private-site-${index}-end`, label };
  return [{
    item: {
      siteId: site.id,
      status: "new",
      cause: index === 0 ? "collection-outage" : "report-delay",
      affected,
      changeRevision: revision,
    },
    since,
    minutes,
  }, site];
}

function count(markup: string, name: string): number {
  return markup.split(`data-testid="queue-age-${name}"`).length - 1;
}

function visibleText(markup: string): string {
  return markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

test("queue age panel SSR", async t => {
  const vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { QueueAgePanel } = await vite.ssrLoadModule("/src/components/management/QueueAgePanel.tsx") as
      typeof import("../../src/components/management/QueueAgePanel.tsx");

    function render(entries: [QueueAge, Option][]) {
      const html = renderToStaticMarkup(createElement(QueueAgePanel, {
        rows: entries.map(([row]) => row),
        sites: new Map(entries.map(([, site]) => [site.id, site])),
        onOpen: () => assert.fail("unexpected navigation during SSR"),
      }));
      assert.match(html, /data-testid="queue-age"/);
      assert.equal(count(html, "summary"), 1);
      assert.ok(!html.includes(revision));
      for (const [, site] of entries) {
        assert.equal(html.split(site.id).length - 1, site.label.includes(site.id) ? 2 : 0);
      }
      return html;
    }

    await t.test("14/15/59/60 minute thresholds preserve row order and impact totals", () => {
      const html = render([
        fixture(60, 0, "합성 지점 가", 7),
        fixture(59, 1, "합성 지점 나", 4),
        fixture(15, 2, "합성 지점 다", 2),
        fixture(14, 3, "합성 지점 라", 9),
      ]);
      const [beforeRows, ...rows] = html.split('data-testid="queue-age-row"');
      assert.equal(rows.length, 3);
      assert.equal(count(html, "open"), 3);
      assert.equal(count(html, "more"), 0);
      assert.doesNotMatch(html, /합성 지점 라/);
      const summary = visibleText(beforeRows);
      for (const total of [/\b3\s*곳/, /\b13\s*대/, /\b1\s*곳/, /\b7\s*대/]) assert.match(summary, total);
      const expectedRows = [
        ["합성 지점 가", 60, /우선\s*점검/, /수집\s*장애/, 7],
        ["합성 지점 나", 59, /점검\s*권장/, /보고\s*지연/, 4],
        ["합성 지점 다", 15, /점검\s*권장/, /보고\s*지연/, 2],
      ] as const;
      for (const [index, [label, minutes, stage, cause, affected]] of expectedRows.entries()) {
        const row = rows[index];
        const content = visibleText(row);
        assert.ok(content.includes(label));
        assert.match(content, new RegExp(`\\b${minutes}\\s*분`));
        assert.match(content, stage);
        assert.match(content, cause);
        assert.match(content, new RegExp(`\\b${affected}\\s*대`));
        assert.match(content, /(?:09:00|오전\s*9:00).*KST/);
        assert.equal(count(row, "open"), 1);
        assert.match(row, /전체\s*진단\s*열기/);
      }
    });

    await t.test("public labels and button names survive removal of a same-name peer", () => {
      const first = fixture(60, 0, "합성 <중복>");
      const second = fixture(59, 1, "합성 <중복>");
      const entries = [first, second];
      function checkNames(html: string, labels: string[]) {
        const rows = html.split('data-testid="queue-age-row"').slice(1);
        assert.equal(rows.length, labels.length);
        for (const [index, label] of labels.entries()) {
          assert.ok(rows[index].includes(`<h4>${label}</h4>`));
          assert.ok(rows[index].includes(`aria-label="${label} 전체 진단 열기"`));
        }
      }

      const name = "합성 &lt;중복&gt;";
      checkNames(render(entries), [name, name]);
      checkNames(render([second]), [name]);

      for (const [, site] of entries) site.label += ` (${site.id})`;
      const labels = entries.map(([, site]) => `${name} (${site.id})`);
      checkNames(render(entries), labels);
      checkNames(render([second]), [labels[1]]);
    });

    await t.test("first ten rows expose the eleventh via more", () => {
      const entries = Array.from({ length: 11 }, (_, index) =>
        fixture(60 - index, index, `합성 지점 ${index}`));
      const ten = render(entries.slice(0, 10));
      const eleven = render(entries);
      assert.equal(count(ten, "row"), 10);
      assert.equal(count(ten, "more"), 0);
      assert.equal(count(eleven, "row"), 10);
      assert.equal(count(eleven, "open"), 10);
      assert.equal(count(eleven, "more"), 1);
      assert.doesNotMatch(eleven, /합성 지점 10/);
      assert.match(visibleText(eleven), /\b11\s*곳/);
    });

    await t.test("zero eligible rows still explain thresholds and observation limits", () => {
      const html = render([]);
      const content = visibleText(html);
      for (const meaning of [
        /\b0\s*곳/, /\b15\s*분/, /\b60\s*분/, /필터/,
        /실제\s*장애\s*시작/, /\b3\s*분/, /관측\s*공백/, /근거/, /초기화|다시/,
      ]) assert.match(content, meaning);
      assert.equal(count(html, "row"), 0);
      assert.equal(count(html, "open"), 0);
      assert.equal(count(html, "more"), 0);
    });
  } finally {
    await vite.close();
  }
});
