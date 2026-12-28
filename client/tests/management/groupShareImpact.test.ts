import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { GroupImpactPage, GroupImpactResult } from "../../src/components/management/contracts.ts";
import type * as ImpactView from "../../src/components/management/GroupImpact.tsx";

let vite: ViteDevServer;
let view: typeof ImpactView;
before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)), configFile: false, appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  view = await vite.ssrLoadModule("/src/components/management/GroupImpact.tsx");
});
after(async () => { await vite?.close(); });

const site = { id: " 서울/동부 ", label: "서울" };
const group = "지원";
const targets = [
  { id: "device-a", editVersion: "a".repeat(64) },
  { id: "device-b", editVersion: "b".repeat(64) },
];
const rows = [
  { ...targets[0], site, group: null },
  { ...targets[1], site, group: { id: "group-b", siteId: site.id, label: group } },
];
const beforeCounts = { inventory: 0, policy: 0, watches: 0 };
const page: GroupImpactPage = {
  scopeRevision: "revision", siteId: site.id, group, asOf: "2026-12-28T00:00:00.000Z", after: beforeCounts,
  items: [
    { ...targets[0], changed: true, before: beforeCounts, teamShares: 2 },
    { ...targets[1], changed: false, before: beforeCounts, teamShares: 3 },
  ],
};
const unexpected = () => assert.fail("unexpected callback");
const props = { rows, targets, group, scopeRevision: page.scopeRevision, onAccessError: unexpected };

test("SSR offers manual opt-in and shows current and affected shares for mixed targets", () => {
  for (const includeTeamShares of [false, true]) {
    const initial = renderToStaticMarkup(createElement(view.GroupImpact, {
      ...props, includeTeamShares, inventory: { previewGroupImpact: async () => assert.fail("SSR must not read") },
    }));
    assert.match(initial, /type="button" data-testid="group-impact-read"/);
    assert.equal(initial.includes("팀 주소록 공유 확인"), includeTeamShares);
    assert.doesNotMatch(initial, /group-share-summary|group-share-row/);

    const html = renderToStaticMarkup(createElement(view.GroupImpactResults, {
      page, siteLabel: site.label, includeTeamShares,
    }));
    if (!includeTeamShares) {
      assert.doesNotMatch(html, /group-share-summary|group-share-row/);
      continue;
    }
    assert.match(html, /data-testid="group-share-summary"/);
    assert.match(html, /전체 현재 유효 팀 주소록 공유 5건/);
    assert.match(html, /그룹 변경 시 해제 예정 2건/);
    assert.match(html, /group-share-row">현재 유효 팀 주소록 공유 2건 · 그룹 변경 시 해제 예정 2건/);
    assert.match(html, /group-share-row">현재 유효 팀 주소록 공유 3건 · 그룹 변경 시 해제 예정 0건/);
    assert.ok(html.includes(`dateTime="${page.asOf}"`));
    assert.match(html, /오전 9:00:00 \(KST\)<\/time>/);
    assert.match(html, /저장 전 기준 시각.*추가·회수·만료.*별칭·담당자·태그/);
  }
});

test("share preview requires the selected mode and exact site ID before publishing", async () => {
  const basicPage = { ...page, items: page.items.map(({ teamShares, ...item }) => item) };
  for (const [includeTeamShares, data, valid] of [
    [true, page, true],
    [true, basicPage, false],
    [true, { ...page, siteId: site.id.trim() }, false],
    [false, basicPage, true],
    [false, page, false],
  ] as const) {
    const signal = new AbortController().signal;
    const published: GroupImpactResult[] = [];
    await view.readGroupImpact({ ...props, includeTeamShares, inventory: {
      previewGroupImpact: async (body, request) => {
        assert.deepEqual(body, { targets, group });
        assert.deepEqual(request, {
          scopeRevision: page.scopeRevision, signal, ...(includeTeamShares ? { includeTeamShares: true } : {}),
        });
        return { ok: true, data };
      },
    } }, signal, result => published.push(result));
    assert.deepEqual(published, [valid ? { ok: true, data } : {
      ok: false, error: { status: 503, code: "unavailable" },
    }]);
  }
});

test("canceled share preview discards a late response", async () => {
  const controller = new AbortController();
  const reply = Promise.withResolvers<GroupImpactResult>();
  const pending = view.readGroupImpact({
    ...props, includeTeamShares: true, inventory: { previewGroupImpact: () => reply.promise },
  }, controller.signal, unexpected);
  controller.abort();
  reply.resolve({ ok: true, data: page });
  await pending;
});
