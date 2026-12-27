import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { DeviceRecord, ManagementSession } from "../../src/components/management/contracts.ts";
import type { DeviceApprovalHistory as HistoryComponent } from "../../src/components/management/DeviceApprovalHistory.tsx";

let vite: ViteDevServer | undefined;
let DeviceApprovalHistory: typeof HistoryComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ DeviceApprovalHistory } = await vite.ssrLoadModule("/src/components/management/DeviceApprovalHistory.tsx"));
});

after(async () => { await vite?.close(); });

const observedAt = "2026-12-27T00:00:00Z";
const site = { id: "site-1", label: "서울 사업장" };
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const device: DeviceRecord = {
  id: "installation-124", name: "업무용 기기", alias: "운영실", site,
  group: { id: "group-1", siteId: site.id, label: "설비팀" }, owner: "관리자",
  os: "windows", version: "0.5.7", lastReportAt: observedAt, reportState: "delayed",
  collectionOutage: null, profile: missing, capabilities: [], lastError: missing, history: missing,
  enrollment: { generation: 2, events: [] },
};
const session: ManagementSession = {
  organization: { id: "org", label: "조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  enrollmentAuditSupported: true,
  scopeRevision: "revision", syncedAt: observedAt,
  scope: { sites: [site], groups: [], os: [] },
};
const detail = { kind: "ready", data: device, refreshing: false } as const;
const props: ComponentProps<typeof HistoryComponent> = {
  id: device.id, detail, session, checking: false,
  inventory: { listEnrollmentAudit: async () => assert.fail("collapsed history must not load") },
  onAccessError: () => assert.fail("collapsed history must not report an access error"),
};

function render(overrides: Partial<typeof props> = {}) {
  return renderToStaticMarkup(createElement(DeviceApprovalHistory, { ...props, ...overrides }));
}

test("eligible device approval history starts collapsed", () => {
  const html = render();
  assert.match(html, /data-testid="device-approval-toggle"[^>]*aria-expanded="false"/);
  assert.doesNotMatch(html, /device-approval-(next|prev)|enrollment-audit-row/);
});

test("approval history requires an eligible session and a current in-scope enrolled device", () => {
  const hidden: Partial<typeof props>[] = [
    { checking: true },
    { detail: { kind: "loading" } },
    { detail: { kind: "error", error: { status: 404, code: "not-found" } } },
    { detail: { ...detail, refreshing: true } },
    { id: "another-device" },
    { detail: { ...detail, data: { ...device, enrollment: undefined } } },
    { session: { ...session, scope: { ...session.scope, sites: [] } } },
    { session: { ...session, principal: { ...session.principal, role: "viewer" } } },
    { session: { ...session, permissions: { ...session.permissions, organization: false } } },
    { session: { ...session, enrollmentAuditSupported: undefined } },
    { inventory: {} },
  ];
  for (const overrides of hidden) assert.equal(render(overrides), "");
});
