import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { Inventory, LiveInventoryRequest, ManagementSession } from "../../src/components/management/contracts.ts";
import type * as Shell from "../../src/components/management/ManagementShell.tsx";

let vite: ViteDevServer | undefined;
let shell: typeof Shell;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    define: { __RETE_MANAGEMENT_PREVIEW__: "false" },
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  shell = await vite.ssrLoadModule("/src/components/management/ManagementShell.tsx") as typeof Shell;
});
after(async () => { await vite?.close(); });

const admin: ManagementSession = {
  organization: { id: "org", label: "테스트 조직" },
  principal: { id: "admin", label: "관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "revision",
  scope: { sites: [], groups: [], os: [] },
  syncedAt: "2026-12-28T00:00:00.000Z",
  enrollmentAuditSupported: true,
};
const unexpected = () => assert.fail("Organization SSR invoked a callback");
const base: Inventory<LiveInventoryRequest> = {
  getSession: unexpected,
  listClients: unexpected,
  getDevice: unexpected,
};
const full: Inventory<LiveInventoryRequest> = {
  ...base,
  getAssetLookup: unexpected,
  getGroupHealth: unexpected,
  getSiteReviewQueue: unexpected,
  getSiteReview: unexpected,
  reviewSite: unexpected,
  listOnboarding: unexpected,
  listRetired: unexpected,
  listEnrollmentAudit: unexpected,
  listMemberScopes: unexpected,
  listReceipts: unexpected,
  getReceipt: unexpected,
  getServiceAuditSummary: unexpected,
};
const panels = {
  asset: 'data-testid="asset-lookup-toggle"',
  health: 'data-testid="group-health-read"',
  review: 'data-testid="review-queue-toggle"',
  onboarding: 'data-testid="onboarding-toggle"',
  retired: 'data-testid="retired-toggle"',
  enrollment: 'data-testid="enrollment-audit-toggle"',
  members: 'data-testid="member-scopes-toggle"',
  receipts: 'data-testid="history-toggle"',
  service: 'data-testid="service-audit-toggle"',
  overview: 'class="org-grid"',
} as const;
type Destination = keyof typeof panels;

function render(inventory: Inventory<LiveInventoryRequest>, account = admin, refreshing = false, backgroundCheck = false) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { hash: "#/manage/organization" } },
  });
  try {
    return renderToStaticMarkup(createElement(shell.ManagementShell, {
      inventory,
      liveSession: { kind: "ready", data: account, refreshing },
      backgroundCheck,
      onSignIn: unexpected,
      onLogout: unexpected,
    }));
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

function attribute(tag: string, name: string) {
  const value = tag.match(new RegExp(`\\s${name}="([^"]+)"`))?.[1];
  assert.ok(value, `Missing ${name} on ${tag}`);
  return value;
}

function assertDestinations(html: string, expected: readonly Destination[], wrapped = expected) {
  assert.equal(html.includes('data-testid="org-jumps"'), expected.length > 0);
  const buttons = [...html.matchAll(/<button\b[^>]*data-testid="org-jump-([\w-]+)"[^>]*>/g)];
  const targets = [...html.matchAll(/<[^>]+\sdata-testid="org-target-([\w-]+)"[^>]*>/g)];
  assert.deepEqual(buttons.map(match => match[1]).sort(), [...expected].sort());
  assert.deepEqual(targets.map(match => match[1]).sort(), [...wrapped].sort());
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(match => match[1]);
  for (const button of buttons) {
    const key = button[1] as Destination;
    const index = targets.findIndex(target => target[1] === key);
    const target = targets[index];
    const id = attribute(target[0], "id");
    assert.equal(attribute(button[0], "type"), "button");
    assert.equal(attribute(button[0], "aria-controls"), id);
    assert.equal(ids.filter(candidate => candidate === id).length, 1);
    assert.ok(html.slice(target.index, targets[index + 1]?.index).includes(panels[key]), `Missing panel for ${key}`);
  }
}

test("full admin navigation links uniquely to the original panels", () => {
  assertDestinations(render(full), Object.keys(panels) as Destination[]);
});

test("partial support omits unavailable panels and retains retired inventory", () => {
  const html = render({
    ...base,
    getAssetLookup: unexpected,
    listEnrollmentAudit: unexpected,
    getSiteReviewQueue: unexpected,
    getSiteReview: unexpected,
    listReceipts: unexpected,
  }, { ...admin, enrollmentAuditSupported: undefined });
  assertDestinations(html, ["asset", "retired", "overview"]);
  for (const key of ["health", "review", "onboarding", "enrollment", "members", "receipts", "service"] as const) {
    assert.ok(!html.includes(panels[key]), `Unexpected panel for ${key}`);
  }
});

test("viewers keep the overview without admin panels or shortcuts", () => {
  const html = render(full, { ...admin, principal: { ...admin.principal, role: "viewer" } });
  assertDestinations(html, [], ["overview"]);
  for (const [key, marker] of Object.entries(panels)) {
    assert.equal(html.includes(marker), key === "overview", key);
  }
});

test("background sync keeps the mounted admin panels", () => {
  assertDestinations(render(full, admin, true, true), Object.keys(panels) as Destination[]);
});

test("denied organization access and blocking sync render zero destinations", () => {
  const denied = render(full, { ...admin, permissions: { ...admin.permissions, organization: false } });
  const syncing = render(full, admin, true);
  for (const html of [denied, syncing]) {
    assertDestinations(html, []);
    for (const marker of Object.values(panels)) assert.ok(!html.includes(marker), marker);
  }
});
