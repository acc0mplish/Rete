import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AssetRecord } from "../../src/components/management/contracts.ts";
import { createTestServer } from "../vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
let evidence: typeof import("../../src/components/management/AssetEvidence.tsx");
let filters: typeof import("../../src/components/management/AssetEvidenceFilters.tsx");

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  evidence = await vite.ssrLoadModule("/src/components/management/AssetEvidence.tsx") as typeof evidence;
  filters = await vite.ssrLoadModule("/src/components/management/AssetEvidenceFilters.tsx") as typeof filters;
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-28T00:00:00.000Z";
const earlier = "2026-12-27T23:59:59.999Z";
const later = "2026-12-28T00:00:00.001Z";
const active = {
  kind: "active",
  siteId: "synthetic-site",
  name: "synthetic-asset",
  generation: 2,
  event: "replaced",
  recordedAt: asOf,
  lastReportAt: earlier,
  suspended: true,
  collectionOutage: true,
} satisfies AssetRecord;

function renderEvidence(record: AssetRecord | null): string {
  return renderToStaticMarkup(createElement(evidence.AssetEvidence, { record, asOf }));
}

function timestamps(html: string): string[] {
  return Array.from(html.matchAll(/<time\b[^>]*\bdatetime="([^"]+)"[^>]*>([^<]+)<\/time>/gi),
    ([, timestamp, label]) => {
      assert.match(label, /\bUTC\b/);
      return timestamp;
    });
}

function warningCount(html: string): number {
  const copy = html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  return Array.from(copy.matchAll(/조회\s*(?:기준\s*)?시각[^.!?]*?(?:늦|이후|초과)/g)).length;
}

test("active evidence shows the event and UTC receipt even when reporting is suspended and collection is down", () => {
  const html = renderEvidence(active);
  assert.match(html, /설치본 교체/);
  assert.deepEqual(timestamps(html), [asOf, earlier]);
  assert.equal(warningCount(html), 0);
  assert.doesNotMatch(html, /synthetic-(?:site|asset)/);
  assert.doesNotMatch(html, /온라인|교체 후 수신/);

  const noReceipt = renderEvidence({ ...active, lastReportAt: null });
  assert.deepEqual(timestamps(noReceipt), [asOf]);
  assert.match(noReceipt, /수신 기록 없음/);
});

test("future event and receipt each warn independently, with equality accepted", () => {
  for (const [recordedAt, lastReportAt, expected] of [
    [asOf, asOf, 0],
    [later, asOf, 1],
    [asOf, later, 1],
    [later, later, 2],
  ] as const) {
    const html = renderEvidence({ ...active, recordedAt, lastReportAt });
    assert.deepEqual(timestamps(html), [recordedAt, lastReportAt]);
    assert.equal(warningCount(html), expected, JSON.stringify({ recordedAt, lastReportAt }));
  }
});

test("retired evidence shows only retirement time, and planned or missing records add no evidence", () => {
  const retired = {
    kind: "retired", siteId: active.siteId, generation: active.generation, retiredAt: asOf,
  } satisfies AssetRecord;
  const html = renderEvidence(retired);
  assert.match(html, /퇴역/);
  assert.deepEqual(timestamps(html), [asOf]);
  assert.doesNotMatch(html, /수신|설치본 교체/);
  assert.equal(warningCount(html), 0);
  const futureRetirement = renderEvidence({ ...retired, retiredAt: later });
  assert.deepEqual(timestamps(futureRetirement), [later]);
  assert.equal(warningCount(futureRetirement), 1);

  for (const record of [null, { kind: "planned", siteId: active.siteId, name: active.name }] as const) {
    assert.equal(renderEvidence(record), "");
  }
});

test("filters render labeled selects, selected options, reset, and a zero-result status", () => {
  const html = renderToStaticMarkup(createElement(filters.AssetEvidenceFilters, {
    event: "replaced",
    report: "outage",
    generation: "higher",
    onEvent: () => {},
    onReport: () => {},
    onGeneration: () => {},
    total: 3,
    shown: 0,
  }));

  for (const [control, selection] of [["event", "replaced"], ["report", "outage"], ["generation", "higher"]] as const) {
    const select = html.match(new RegExp(`(<select\\b[^>]*data-testid="asset-batch-${control}"[^>]*>)(.*?)</select>`, "s"));
    assert.ok(select, control);
    const [, tag, options] = select;
    const id = tag.match(/\bid="([^"]+)"/)?.[1];
    const labels = Array.from(html.matchAll(/<label\b([^>]*)>(.*?)<\/label>/gs));
    assert.ok(labels.some(([, attrs, body]) => body.includes(tag) || (id && attrs.includes(`for="${id}"`))), control);
    assert.deepEqual(
      Array.from(options.matchAll(/<option\b([^>]*)>/g), ([, attrs]) => attrs)
        .filter(attrs => /\bselected=""/.test(attrs))
        .map(attrs => attrs.match(/\bvalue="([^"]+)"/)?.[1]),
      [selection],
    );
    if (control === "generation") {
      assert.ok(labels.some(([, , body]) => body.startsWith("세대 대조") && body.includes(tag)));
      assert.deepEqual(
        Array.from(options.matchAll(/<option\b[^>]*\bvalue="([^"]+)"[^>]*>([^<]+)<\/option>/g),
          ([, value, label]) => [value, label]),
        [
          ["all", "전체"],
          ["match", "일치"],
          ["mismatch", "불일치"],
          ["higher", "등록 세대가 높음"],
          ["lower", "등록 세대가 낮음"],
          ["unknown", "비교 불가"],
          ["omitted", "기대 세대 미입력"],
        ],
      );
      const description = tag.match(/\baria-describedby="([^"]+)"/)?.[1];
      assert.ok(description);
      assert.ok(html.includes(`<p id="${description}">세대 대조로 이전 키 폐기를 확인할 수 없습니다.</p>`));
    }
  }

  const reset = html.match(/<button\b[^>]*data-testid="asset-batch-reset"[^>]*>/);
  assert.ok(reset);
  assert.match(reset[0], /\btype="button"/);
  assert.doesNotMatch(reset[0], /\bdisabled/);
  const status = html.match(/<([\w-]+)\b([^>]*data-testid="asset-batch-visible"[^>]*)>(.*?)<\/\1>/s);
  assert.ok(status);
  assert.match(status[2], /\brole="status"/);
  assert.match(status[3].replace(/<[^>]*>/g, ""), /전체\s*3\s*건\s*중\s*0\s*건/);
  assert.doesNotMatch(status[3], /<(?:select|button)\b/);
  assert.match(status[3], /(?:일치|조건|해당)[^<>]*(?:없|찾지 못)/);
  assert.match(html, /현재 연결.*작업 실행.*교체 후 수신.*확인할 수 없/);
});

test("receipt review checkbox requires receipt support and both review props", () => {
  const base = {
    event: "all", report: "all", generation: "all",
    onEvent: () => {}, onReport: () => {}, onGeneration: () => {},
    total: 3, shown: 3,
  } as const;
  const receipt = { receipt: "all", onReceipt: () => {} } as const;
  const review = { reviewOnly: true, onReviewOnly: () => {} };
  const render = (props: Partial<Parameters<typeof filters.AssetEvidenceFilters>[0]>) =>
    renderToStaticMarkup(createElement(filters.AssetEvidenceFilters, { ...base, ...props }));
  const checkbox = /<input\b[^>]*data-testid="asset-batch-review"[^>]*>/;

  for (const props of [review, receipt, { ...receipt, reviewOnly: true }, { ...receipt, onReviewOnly: review.onReviewOnly }]) {
    assert.doesNotMatch(render(props), checkbox);
  }

  for (const reviewOnly of [false, true]) {
    const html = render({ ...receipt, ...review, reviewOnly });
    const input = html.match(checkbox);
    assert.ok(input);
    assert.match(input[0], /\btype="checkbox"/);
    assert.equal(/\bchecked=""/.test(input[0]), reviewOnly);
    assert.match(html, /첫 수신 대조가 필요한 설치본만/);
  }
});
