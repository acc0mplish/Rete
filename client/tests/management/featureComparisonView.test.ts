import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { DeviceRecord, FeatureHistoryEntry, RecentReport } from "../../src/components/management/contracts.ts";
import type { DeviceDetail as DeviceDetailComponent } from "../../src/components/management/DeviceDetail.tsx";

let vite: ViteDevServer | undefined;
let DeviceDetail: typeof DeviceDetailComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceDetail } = await vite.ssrLoadModule("/src/components/management/DeviceDetail.tsx"));
});

after(async () => {
  await vite?.close();
});

const latest: RecentReport = {
  sequence: 42, receivedAt: "2026-12-28T00:02:00.000Z", os: "windows", version: "1.2.3",
};
const previous: RecentReport = {
  ...latest, sequence: 41, receivedAt: "2026-12-28T00:01:00.000Z",
};
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const previousBuild = {
  schemaVersion: 1, os: previous.os, version: previous.version, profile: "full",
  terminalExcluded: true, microphoneExcluded: false,
} as const;

function featureReport(profile: string, modules: FeatureHistoryEntry["modules"]) {
  return {
    profile: { kind: "observed", value: profile, observedAt: latest.receivedAt } as const,
    capabilities: Object.entries(modules).map(([id, reportedStatus]) => ({
      id, label: id, reportedStatus,
      available: { kind: "observed", value: reportedStatus === "available", observedAt: latest.receivedAt } as const,
    })),
    featureHistory: [{ sequence: latest.sequence, modules }],
  };
}

const latestDesktop = { sequence: latest.sequence, build: null };

const device: DeviceRecord = {
  id: "pc_1", name: "업무용 기기", alias: null, site: { id: "site-1", label: "서울 사업장" },
  group: null, owner: null, os: latest.os, version: latest.version, lastReportAt: latest.receivedAt,
  reportState: "normal", collectionOutage: null, lastError: missing, history: missing,
  enrollment: { generation: 2, events: [] },
  recentReports: [latest, previous],
  desktopHistory: [
    latestDesktop,
    { sequence: previous.sequence, build: previousBuild },
  ],
  ...featureReport("full", { terminal: "available", "clipboard.text-image": "available" }),
};

function render(data: DeviceRecord = device, refreshing = false): string {
  return renderToStaticMarkup(createElement(DeviceDetail, {
    id: data.id,
    detail: { kind: "ready", data, refreshing },
    layout: "panel",
    onClose: () => {},
    onRetry: () => {},
    onRegisterHeading: () => {},
  }));
}

const sectionMarker = /data-testid="feature-comparison"/;
const rowMarker = /data-testid="feature-comparison-row"/;
const mismatchMarker = /data-mismatch=/;

function visibleText(html: string) {
  return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

function comparison(html: string) {
  const section = html.match(/(<section\b[^>]*data-testid="feature-comparison"[^>]*>)(.*?)<\/section>/s);
  assert.ok(section, "기기 상세에 기능 대조 섹션이 있어야 합니다.");
  const [, tag, body] = section;
  const rows = Array.from(
    body.matchAll(/(<([\w-]+)\b[^>]*data-testid="feature-comparison-row"[^>]*>)(.*?)<\/\2>/gs),
    ([, rowTag, , content]) => ({ tag: rowTag, text: visibleText(content) }),
  );
  return { reason: tag.match(/data-reason="([^"]+)"/)?.[1], body, text: visibleText(body), rows };
}

test("feature comparison is visible for administrators and hidden while refreshing or without administrator evidence", () => {
  for (const html of [
    render({ ...device, enrollment: undefined, desktopHistory: undefined, history: { ...missing, reason: "forbidden" } }),
    render({ ...device, enrollment: undefined }),
    render({ ...device, desktopHistory: undefined }),
    render(device, true),
  ]) {
    assert.doesNotMatch(html, sectionMarker);
    assert.match(html, /data-testid="reported-features"/);
  }
  assert.match(render(device, false), sectionMarker);
});

test("latest desktop build still uses the PRD-103 view", () => {
  const html = render({
    ...device,
    desktopBuild: { ...previousBuild, receivedAt: latest.receivedAt },
    featureHistory: [{ sequence: previous.sequence, modules: { terminal: "available" } }],
    desktopHistory: [
      { sequence: latest.sequence, build: previousBuild },
      { sequence: previous.sequence, build: null },
    ],
  });
  assert.match(html, /data-testid="build-comparison"/);
  assert.match(html, /data-testid="reported-features"/);
  assert.doesNotMatch(html, sectionMarker);
});

test("latest feature states compare against prior build roles and flag only the mismatch", () => {
  const html = render();
  assert.match(html, /data-testid="reported-features"/);
  assert.doesNotMatch(html, /data-testid="build-comparison"/);
  const { reason, text, rows } = comparison(html);
  assert.equal(reason, undefined);
  assert.match(text, /M2.*test-no-terminal-windows/);
  assert.match(text, /직전.*순번\s*[:#]?\s*41\b/);
  assert.match(text, /직전.*프로필\s+full\b/);
  assert.match(text, /최신.*프로필\s+full\b/);
  assert.match(text, /권한/);
  assert.match(text, /동일/);
  assert.deepEqual(rows.map(row => row.tag.match(/data-feature="([^"]+)"/)?.[1]), [
    "terminal", "clipboard.text-image", "core.host",
  ]);
  const [terminal, clipboard, host] = rows;
  assert.match(terminal.tag, /data-mismatch="true"/);
  assert.match(terminal.text, /터미널.*사용\s*가능.*차이/);
  assert.doesNotMatch(clipboard.tag, mismatchMarker);
  assert.match(clipboard.text, /클립보드.*호스트.*제어기.*사용\s*가능/);
  assert.doesNotMatch(host.tag, mismatchMarker);
  assert.match(host.text, /호스트.*미확인/);
});

test("controller host omission is out of scope and does not trigger a mismatch", () => {
  const controller = { ...previousBuild, profile: "controller", terminalExcluded: false } as const;
  for (const modules of [
    { terminal: "available" },
    { terminal: "available", "core.host": "not-applicable" },
  ] as const) {
    const { reason, text, rows } = comparison(render({
      ...device,
      ...featureReport("controller", modules),
      desktopHistory: [latestDesktop, { sequence: previous.sequence, build: controller }],
    }));
    assert.equal(reason, undefined);
    assert.match(text, /controller-windows/);
    const host = rows.find(row => /data-feature="core.host"/.test(row.tag));
    assert.ok(host);
    assert.match(host.text, modules["core.host"] === undefined ? /제어 전용 · 대상 아님/ : /해당 없음/);
    assert.doesNotMatch(host.tag, mismatchMarker);
  }
});

test("unavailable comparisons explain the reason and suppress rows and warnings", () => {
  const cases: readonly { reason: string; wording: RegExp; data: DeviceRecord }[] = [
    {
      reason: "missing", wording: /직전 빌드 근거 미확인/,
      data: { ...device, desktopHistory: [latestDesktop, { sequence: previous.sequence, build: null }] },
    },
    {
      reason: "gap", wording: /보고 순번이 연속되지 않음/,
      data: {
        ...device, recentReports: [latest, { ...previous, sequence: 40 }],
        desktopHistory: [latestDesktop, { sequence: 40, build: previousBuild }],
      },
    },
    {
      reason: "clock", wording: /수신 시각 확인 필요/,
      data: { ...device, recentReports: [latest, { ...previous, receivedAt: "2026-12-28T00:03:00.000Z" }] },
    },
    {
      reason: "changed", wording: /운영체제 또는 버전 변경/,
      data: { ...device, recentReports: [latest, { ...previous, version: "1.2.2" }] },
    },
    {
      reason: "profile", wording: /프로필 변경/,
      data: { ...device, ...featureReport("agent", { terminal: "available", "core.host": "available" }) },
    },
    ...[
      featureReport("controller", { terminal: "available", "core.host": "available" }),
      featureReport("full", { terminal: "available", "core.host": "not-applicable" }),
      featureReport("agent", { terminal: "available", "core.host": "not-applicable" }),
      featureReport("unknown", { terminal: "available" }),
    ].map(report => ({
      reason: "inconsistent", wording: /기능 보고 근거 불일치/, data: { ...device, ...report },
    })),
  ];

  for (const { reason, wording, data } of cases) {
    const result = comparison(render(data));
    assert.equal(result.reason, reason);
    assert.match(result.text, wording);
    assert.doesNotMatch(result.body, rowMarker);
    assert.doesNotMatch(result.body, mismatchMarker);
    assert.doesNotMatch(result.text, /test-no-terminal-windows/);
    if (reason === "profile") {
      assert.match(result.text, /직전.*순번\s*[:#]?\s*41\b/);
      assert.match(result.text, /\bfull\b/);
      assert.match(result.text, /\bagent\b/);
    }
  }
});
