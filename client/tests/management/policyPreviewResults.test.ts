import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DeviceRow, PolicyPreview } from "../../src/components/management/contracts.ts";
import type * as View from "../../src/components/management/PolicyPreviewResults.tsx";

let vite: ViteDevServer | undefined;
let view: typeof View;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/PolicyPreviewResults.tsx") as typeof View;
});

after(async () => {
  await vite?.close();
});

function device(id: string, siteId: string, groupId: string | null, siteLabel = "본점"): DeviceRow {
  return {
    id, name: id, alias: null, owner: null, os: "linux", version: "1",
    lastReportAt: null, reportState: "never-reported",
    site: { id: siteId, label: siteLabel },
    group: groupId === null ? null : { id: groupId, label: "개발", siteId },
  };
}

const rows = [
  device("installation-".repeat(20) + "b", "site-b", "group-b"),
  device("installation-a", "site-a", "group-a"),
  device("installation-c", "site-c", null, "지점"),
];

const preview: PolicyPreview = {
  scopeRevision: "rev-1",
  module: "terminal",
  items: [
    {
      id: rows[0].id, generation: 2, groupId: "group-b", organization: "allow",
      group: "approval_required", device: null, proposed: "approval_required", conflict: true,
      local: "unknown", effective: "unknown",
    },
    {
      id: rows[1].id, generation: 1, groupId: "group-a", organization: "allow",
      group: null, device: "deny", proposed: "deny", conflict: true,
      local: "unknown", effective: "unknown",
    },
    {
      id: rows[2].id, generation: 1, groupId: null, organization: "allow",
      group: null, device: null, proposed: "allow", conflict: false,
      local: "unknown", effective: "unknown",
    },
  ],
};

function render(selection: readonly DeviceRow[] = rows, result: PolicyPreview = preview) {
  return renderToStaticMarkup(createElement(view.PolicyPreviewResults, { preview: result, rows: selection }));
}

test("renders view-only request scope and draft decisions without device report comparisons", () => {
  const html = render(rows, {
    ...preview,
    module: "session.view-only" as PolicyPreview["module"],
  });

  const scope = html.match(/<p\b[^>]*data-testid="policy-view-only-scope"[^>]*>(.*?)<\/p>/)?.[1];
  assert.ok(scope, "expected a view-only scope paragraph");
  for (const phrase of ["보기 전용 세션 요청", "현장 잠금", "원격 입력"]) {
    assert.ok(scope.includes(phrase), phrase);
  }

  const renderedRows = html.split('data-testid="policy-row">').slice(1);
  assert.equal(renderedRows.length, rows.length);
  for (const [index, [decision, source]] of [
    ["승인 필요", "그룹"], ["거부", "기기"], ["허용", "조직"],
  ].entries()) {
    const row = renderedRows[index];
    assert.ok(row.includes(`data-testid="policy-proposed"><strong>${decision}</strong>`));
    assert.ok(row.includes(`data-testid="policy-sources">${source}</dd>`));
    assert.match(row, /<dt>로컬 정책<\/dt><dd>미확인<\/dd><dt>실제 적용<\/dt><dd>미확인<\/dd>/);
  }

  const sourceOptions = html.match(/<select[^>]*data-testid="policy-source-filter"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(sourceOptions);
  assert.deepEqual(
    Array.from(sourceOptions.matchAll(/<option value="([^"]+)"/g), ([, value]) => value),
    ["all", "organization", "group", "device", "multiple"],
  );
  assert.doesNotMatch(html, /마지막 기기 보고 유효값과 비교합니다|기기 보고와 초안을 대조한 결과|보고된 로컬 설정이 유지된다고 가정합니다/);
  assert.doesNotMatch(html, /로컬 거부 차이|data-testid="policy-(observation|comparison|local-gap)"/);
});

test("compares mixed view-only reports without inferring host lock or enforcement", () => {
  const receivedAt = "2026-12-27T00:26:00.123Z";
  const html = render(rows, {
    ...preview,
    module: "session.view-only" as PolicyPreview["module"],
    items: [
      {
        ...preview.items[0], local: "deny", effective: "deny",
        observation: { version: 42, receivedAt },
      },
      {
        ...preview.items[1], local: "allow", effective: "deny",
        observation: { version: 43, receivedAt },
      },
      preview.items[2],
    ],
  });

  const scope = html.match(/<p\b[^>]*data-testid="policy-view-only-scope"[^>]*>(.*?)<\/p>/)?.[1];
  assert.ok(scope, "expected a view-only scope paragraph with mixed reports");
  assert.match(scope, /보기 전용 세션 요청/);
  assert.match(scope, /현장 잠금[^.]*변경하지 않/);
  assert.match(scope, /거부[^.]*원격 입력[^.]*뜻하지 않/);
  assert.doesNotMatch(html, /보고가 지원되지/);
  assert.match(html, /실제 (?:정책 )?(?:적용|집행) 여부[^.<]*(?:확인할 수 없|판단할 수 없|증명하지|보장하지)/);

  assert.match(html, /초안 대비 일치 1대 · 차이 1대 · 미확인 1대/);
  assert.match(html, /<option value="different">차이<\/option>/);
  assert.match(html, /<option value="unknown">미확인<\/option>/);
  assert.match(html, /<option value="localDeny">로컬 거부 차이<\/option>/);

  const renderedRows = html.split('data-testid="policy-row">').slice(1);
  assert.equal(renderedRows.length, rows.length);
  const [denied, matching, unreported] = renderedRows;
  assert.match(denied, /data-testid="policy-proposed"><strong>승인 필요<\/strong>/);
  assert.match(denied, /data-testid="policy-sources">그룹<\/dd>/);
  assert.match(denied, /data-testid="policy-local-gap">[^<]*로컬 거부[^<]*승인 필요/);
  assert.match(denied, /data-testid="policy-local-projection">거부<\/dd>/);
  assert.match(denied, /data-testid="policy-local-sources">로컬<\/dd>/);
  assert.match(denied, /data-testid="policy-impact">동일<\/dd>/);
  assert.match(denied, /data-testid="policy-observation"/);
  assert.match(denied, /기기 보고 로컬 정책<\/dt><dd>거부<\/dd>/);
  assert.match(denied, /기기 보고 유효값<\/dt><dd>거부<\/dd>/);
  assert.match(denied, /정책 버전<\/dt><dd>42<\/dd>/);
  assert.ok(denied.includes(`서버 수신 시각</dt><dd><time dateTime="${receivedAt}">${receivedAt}</time></dd>`));
  assert.match(denied, /data-testid="policy-comparison">차이<\/dd>/);

  assert.match(matching, /data-testid="policy-sources">기기<\/dd>/);
  assert.match(matching, /정책 버전<\/dt><dd>43<\/dd>/);
  assert.match(matching, /data-testid="policy-comparison">일치<\/dd>/);
  assert.doesNotMatch(denied + matching, /<dt>실제 적용<\/dt>/);

  assert.match(unreported, /data-testid="policy-sources">조직<\/dd>/);
  assert.match(unreported, /<dt>로컬 정책<\/dt><dd>미확인<\/dd><dt>실제 적용<\/dt><dd>미확인<\/dd>/);
  assert.match(unreported, /data-testid="policy-local-projection">미확인<\/dd>/);
  assert.doesNotMatch(unreported, /data-testid="policy-(observation|comparison|local-gap|local-sources)"/);
});

test("omits the view-only request scope for terminal and clipboard previews", () => {
  for (const module of ["terminal", "clipboard.text-image"] as const) {
    const html = render(rows, { ...preview, module });
    assert.match(html, /data-testid="policy-results"/, module);
    assert.doesNotMatch(html, /data-testid="policy-view-only-scope"|보기 전용 세션 요청/, module);
  }
});

test("renders selected order, rule sources, outcomes, conflicts and unknown policies", () => {
  const html = render();
  assert.match(html, /data-testid="policy-results"/);
  assert.match(html, /정책 초안은 저장·발행되지 않습니다/);
  assert.match(html, /전체 3대 · 거부 1대 · 승인 필요 1대 · 허용 1대 · 충돌 2대/);
  assert.match(html, /일치 0대 · 차이 0대 · 미확인 3대/);
  assert.doesNotMatch(html, /data-testid="policy-(observation|comparison)"/);
  const renderedRows = html.split('data-testid="policy-row">').slice(1);
  assert.equal(renderedRows.length, rows.length);
  for (const [index, row] of renderedRows.entries()) {
    assert.ok(row.includes(`<dt>기기 ID</dt><dd>${rows[index].id}</dd>`));
    assert.match(row, /<dt>로컬 정책<\/dt><dd>미확인<\/dd><dt>실제 적용<\/dt><dd>미확인<\/dd>/);
  }
  assert.match(renderedRows[0], /<dt>등록 세대<\/dt><dd>2<\/dd>/);
  assert.match(renderedRows[0], /조직 규칙<\/dt><dd>허용<\/dd><dt>그룹 규칙<\/dt><dd>승인 필요<\/dd><dt>기기 규칙<\/dt><dd>없음<\/dd>/);
  assert.match(renderedRows[0], /data-testid="policy-proposed"><strong>승인 필요<\/strong><\/dd><dt>충돌<\/dt><dd>있음<\/dd>/);
  assert.match(renderedRows[1], /기기 규칙<\/dt><dd>거부<\/dd>/);
  assert.match(renderedRows[1], /data-testid="policy-proposed"><strong>거부<\/strong>/);
  assert.match(renderedRows[2], /data-testid="policy-proposed"><strong>허용<\/strong><\/dd><dt>충돌<\/dt><dd>없음<\/dd>/);
  for (const [index, source] of ["그룹", "기기", "조직"].entries()) {
    assert.match(renderedRows[index], new RegExp(`data-testid="policy-sources">${source}</dd>`));
  }
  assert.doesNotMatch(html, /data-testid="policy-local-gap"/);
  assert.doesNotMatch(html, /<(button|input|textarea|form)\b|tabindex=|contenteditable=/i);
  assert.equal(html.match(/<select\b/g)?.length, 2);
  assert.match(html, /<label[^>]*>초안·로컬 반영 결과 필터<select data-testid="policy-result-filter"/);
  assert.match(html, /<option value="all" selected="">전체<\/option>/);
  for (const [value, label] of [
    ["different", "차이"], ["same", "일치"], ["unknown", "미확인"], ["conflict", "규칙 충돌"],
  ]) {
    assert.ok(html.includes(`<option value="${value}">${label}</option>`));
  }
  const sourceOptions = html.match(/<select[^>]*data-testid="policy-source-filter"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(sourceOptions);
  assert.match(sourceOptions, /<option value="all" selected="">전체<\/option>/);
  assert.deepEqual(
    Array.from(sourceOptions.matchAll(/<option value="([^"]+)"[^>]*>([^<]+)<\/option>/g), ([, value, label]) => [value, label]),
    [
      ["all", "전체"], ["organization", "조직"], ["group", "그룹"],
      ["device", "기기"], ["multiple", "여러 출처"], ["localDeny", "로컬 거부 차이"],
    ],
  );
  assert.match(html, /aria-live="polite">필터 결과 3대<\/p>/);
});

test("renders tied decision sources and a reported local denial that differs from the draft", () => {
  const observation = { version: 42, receivedAt: "2026-12-27T00:26:00.123Z" };
  const html = render(rows, {
    ...preview,
    items: [
      {
        ...preview.items[0], organization: "approval_required", device: "approval_required", conflict: false,
        local: "deny", effective: "deny", observation,
      },
      {
        ...preview.items[1], organization: "approval_required", device: null,
        proposed: "approval_required", conflict: false,
        local: "allow", effective: "approval_required", observation,
      },
      { ...preview.items[2], organization: "approval_required", proposed: "approval_required" },
    ],
  });
  const [gap, match, unreported] = html.split('data-testid="policy-row">').slice(1);
  const sources = gap.match(/data-testid="policy-sources">([^<]+)<\/dd>/)?.[1];
  assert.match(sources ?? "", /^조직\W+그룹\W+기기$/u);
  assert.match(gap, /data-testid="policy-local-gap">[^<]*로컬 거부[^<]*승인 필요/);
  assert.match(gap, /data-testid="policy-comparison">차이<\/dd>/);
  assert.match(match, /data-testid="policy-comparison">일치<\/dd>/);
  assert.doesNotMatch(match + unreported, /data-testid="policy-local-gap"/);
  assert.doesNotMatch(unreported, /data-testid="policy-observation"/);
});

test("renders all policy impact options, counts and row verdicts", () => {
  const observation = { version: 42, receivedAt: "2026-12-27T00:26:00.123Z" };
  const extra = device("installation-d", "site-c", null);
  const selection = [...rows, extra];
  const items: PolicyPreview["items"] = [
    { ...preview.items[0], observation, local: "deny", effective: "allow" },
    { ...preview.items[2], observation, local: "allow", effective: "deny", id: rows[1].id, groupId: "group-a" },
    { ...preview.items[2], observation, local: "deny", effective: "deny" },
    { ...preview.items[2], id: extra.id },
  ];
  const expectations = [
    ["stricter", "제한 강화"],
    ["looser", "제한 완화"],
    ["unchanged", "동일"],
    ["unverified", "미확인"],
  ] as const;

  const html = render(selection, { ...preview, items });
  const options = html.match(/<select[^>]*data-testid="policy-result-filter"[^>]*>(.*?)<\/select>/)?.[1];
  assert.ok(options);
  assert.ok(options.endsWith(expectations.map(([value, label]) =>
    `<option value="${value}">로컬 반영 후 ${label}</option>`
  ).join("")));
  const summary = html.match(/data-testid="policy-impact-summary"[^>]*>([^<]*)</)?.[1];
  assert.ok(summary);
  const renderedRows = html.split('data-testid="policy-row">').slice(1);
  assert.equal(renderedRows.length, expectations.length);

  for (const [index, [value, label]] of expectations.entries()) {
    assert.match(summary, new RegExp(`${label} 1대`));
    assert.match(renderedRows[index], new RegExp(
      `<dt>기기 보고 유효값 대비</dt><dd[^>]*data-testid="policy-impact"[^>]*>${label}</dd>`
    ));
    assert.deepEqual(view.filterPolicyResultRows(selection, items, value), [
      { row: selection[index], item: items[index] },
    ]);
  }
});

test("shows no local denial gap when the draft also denies", () => {
  const item = {
    ...preview.items[1], local: "deny", effective: "deny",
    observation: { version: 42, receivedAt: "2026-12-27T00:26:00.123Z" },
  } as const;
  const html = render([rows[1]], { ...preview, items: [item] });
  assert.match(html, /data-testid="policy-comparison">일치<\/dd>/);
  assert.doesNotMatch(html, /data-testid="policy-local-gap"/);
});

test("compares the draft with the reported effective action and preserves unknown rows", () => {
  const receivedAt = "2026-12-27T00:26:00.123Z";
  const html = render(rows, {
    ...preview,
    items: [
      { ...preview.items[0], local: "allow", effective: "approval_required", observation: { version: 42, receivedAt } },
      { ...preview.items[1], local: "allow", effective: "allow", observation: { version: 43, receivedAt } },
      preview.items[2],
    ],
  });

  assert.equal(html.match(/role="status"/g)?.length, 1);
  assert.match(html, /<p role="status">전체 3대 · 거부 1대 · 승인 필요 1대 · 허용 1대 · 충돌 2대<\/p>/);
  assert.match(html, /<p aria-label="초안 비교 요약">초안 대비 일치 1대 · 차이 1대 · 미확인 1대<\/p>/);
  assert.match(html, /기기 보고 기준으로 대조합니다/);
  const [match, difference, unknown] = html.split('data-testid="policy-row">').slice(1);
  assert.match(match, /data-testid="policy-observation"/);
  assert.match(match, /기기 보고 로컬 정책<\/dt><dd>허용<\/dd>/);
  assert.match(match, /기기 보고 유효값<\/dt><dd>승인 필요<\/dd>/);
  assert.match(match, /정책 버전<\/dt><dd>42<\/dd>/);
  assert.ok(match.includes(`서버 수신 시각</dt><dd><time dateTime="${receivedAt}">${receivedAt}</time></dd>`));
  assert.match(match, /data-testid="policy-comparison">일치<\/dd>/);
  assert.match(difference, /data-testid="policy-comparison">차이<\/dd>/);
  assert.doesNotMatch(match + difference, /<dt>실제 적용<\/dt>/);
  assert.match(unknown, /<dt>로컬 정책<\/dt><dd>미확인<\/dd><dt>실제 적용<\/dt><dd>미확인<\/dd>/);
  assert.doesNotMatch(unknown, /data-testid="policy-(observation|comparison)"/);
});

test("qualifies duplicate site and group labels with the site ID", () => {
  const html = render();
  assert.ok(html.includes("본점 (site-b) / 개발"));
  assert.ok(html.includes("본점 (site-a) / 개발"));
  const distinctLabels = render([rows[0], device(rows[1].id, "site-a", "group-a", "분점"), rows[2]]);
  assert.ok(distinctLabels.includes("본점 / 개발"));
  assert.ok(distinctLabels.includes("분점 / 개발"));
  assert.doesNotMatch(distinctLabels, /\(site-[ab]\)/);
});

test("filters original row and item pairs in selection order, with independent conflicts", () => {
  const observation = { version: 42, receivedAt: "2026-12-27T00:26:00.123Z" };
  const items: PolicyPreview["items"] = [
    { ...preview.items[0], effective: "approval_required", observation },
    { ...preview.items[1], effective: "allow", observation },
    { ...preview.items[2], effective: "allow" },
  ];
  const cases = {
    all: [0, 1, 2],
    different: [1],
    same: [0],
    unknown: [2],
    conflict: [0, 1],
  } as const;
  for (const filter of ["all", "different", "same", "unknown", "conflict"] as const) {
    const visible = view.filterPolicyResultRows(rows, items, filter);
    assert.equal(visible.length, cases[filter].length, filter);
    for (const [position, index] of cases[filter].entries()) {
      assert.equal(visible[position].row, rows[index], filter);
      assert.equal(visible[position].item, items[index], filter);
    }
  }
  assert.deepEqual(view.filterPolicyResultRows(rows, preview.items, "different"), []);
});

test("announces zero devices for an empty preview", () => {
  const html = render([], { ...preview, items: [] });
  assert.match(html, /필터 결과 0대 · 표시할 기기가 없습니다\./);
  assert.doesNotMatch(html, /data-testid="policy-row"/);
});

test("replaces all results with reload guidance when selection count, identity, order or group changes", () => {
  for (const selection of [
    rows.slice(1),
    [device("replacement", "site-b", "group-b"), rows[1], rows[2]],
    [rows[1], rows[0], rows[2]],
    [device(rows[0].id, "site-b", "other-group"), rows[1], rows[2]],
    [rows[0], rows[1], device(rows[2].id, "site-c", "new-group")],
  ]) {
    const html = render(selection);
    assert.match(html, /role="status">.*다시 조회해 주세요/);
    assert.doesNotMatch(html, /data-testid="policy-(results|row|proposed|result-filter|source-filter|sources|local-gap)"|installation-/);
  }
});
