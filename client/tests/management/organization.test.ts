import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { ViteDevServer } from "vite";
import type { ManagementSession, OrganizationViewProps } from "../../src/components/management/contracts.ts";
import type { OrganizationView as OrganizationViewComponent } from "../../src/components/management/OrganizationView.tsx";

let vite: ViteDevServer | undefined;
let OrganizationView: typeof OrganizationViewComponent;

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ OrganizationView } = await vite.ssrLoadModule("/src/components/management/OrganizationView.tsx"));
});

after(async () => {
  await vite?.close();
});

const session: ManagementSession = {
  organization: { id: "org-1", label: "운영 조직" },
  principal: { id: "account-1", label: "김담당", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "scope-1",
  syncedAt: "2026-12-27T00:00:00Z",
  scope: {
    sites: [
      { id: "site-1", label: "사업장 A" },
      { id: "site-2", label: "사업장 A" },
    ],
    groups: [
      { id: "group-1", siteId: "site-1", label: "운영팀" },
      { id: "group-2", siteId: "site-2", label: "운영팀" },
    ],
    os: [{ id: "windows", label: "Windows" }],
  },
};

const props = {
  organization: { kind: "ready", data: session, refreshing: false },
  onBrowseClients: () => {},
  onRetry: () => {},
} satisfies OrganizationViewProps;

function render(overrides: Partial<OrganizationViewProps> = {}) {
  return renderToStaticMarkup(createElement(OrganizationView, { ...props, ...overrides }));
}

function enabledBrowseScopes(html: string, testId: "browse-site" | "browse-group") {
  return Array.from(html.matchAll(/<button\b[^>]*>/g), ([tag]) => tag)
    .filter(tag => tag.includes(`data-testid="${testId}"`))
    .filter(tag => !/\sdisabled(?:\s|=|>)|\saria-disabled="true"/.test(tag))
    .map(tag => {
      const scopeId = tag.match(/\sdata-scope-id="([^"]+)"/)?.[1];
      assert.ok(scopeId, `Missing data-scope-id on ${testId}`);
      return scopeId;
    })
    .sort();
}

function assertNoBrowseActions(html: string) {
  assert.deepEqual(enabledBrowseScopes(html, "browse-site"), []);
  assert.deepEqual(enabledBrowseScopes(html, "browse-group"), []);
}

test("renders enabled browse buttons with distinct IDs for identically named scopes", () => {
  const html = render();
  assert.match(html, /운영 조직/);
  assert.deepEqual(enabledBrowseScopes(html, "browse-site"), ["site-1", "site-2"]);
  assert.deepEqual(enabledBrowseScopes(html, "browse-group"), ["group-1", "group-2"]);
});

for (const permission of ["organization", "clients"] as const) {
  test(`prevents browsing when ${permission} permission is missing`, () => {
    assertNoBrowseActions(render({
      organization: {
        ...props.organization,
        data: { ...session, permissions: { ...session.permissions, [permission]: false } },
      },
    }));
  });
}

test("prevents browsing during loading, refresh, and access errors", () => {
  assertNoBrowseActions(render({ organization: { kind: "loading" } }));
  assertNoBrowseActions(render({ organization: { ...props.organization, refreshing: true } }));
  assertNoBrowseActions(render({
    organization: { kind: "error", error: { status: 403, code: "no-membership" } },
  }));
});

test("prevents browsing without a navigation callback", () => {
  assertNoBrowseActions(render({ onBrowseClients: undefined }));
});

test("prevents browsing a group whose parent site is outside the allowed scope", () => {
  const html = render({
    organization: {
      ...props.organization,
      data: { ...session, scope: { ...session.scope, sites: session.scope.sites.slice(0, 1) } },
    },
  });
  assert.deepEqual(enabledBrowseScopes(html, "browse-site"), ["site-1"]);
  assert.deepEqual(enabledBrowseScopes(html, "browse-group"), ["group-1"]);
});
