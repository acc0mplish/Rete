import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type { Inventory, LiveInventoryRequest, ManagementSession } from "../../src/components/management/contracts.ts";
import type * as Shell from "../../src/components/management/ManagementShell.tsx";
import type * as Panel from "../../src/components/management/MyLogins.tsx";

let vite: ViteDevServer;
let shell: typeof Shell;
let panel: typeof Panel;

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
  panel = await vite.ssrLoadModule("/src/components/management/MyLogins.tsx") as typeof Panel;
});
after(async () => { await vite?.close(); });

const account: ManagementSession = {
  organization: { id: "org", label: "합성 조직" },
  principal: { id: "viewer", label: "조회자", role: "viewer" },
  permissions: { organization: true, clients: true },
  scopeRevision: "synthetic-scope-revision",
  syncedAt: "2026-12-28T00:00:00.000Z",
  scope: { sites: [], groups: [], os: [] },
};
const sessionRevision = "a".repeat(64);
const unexpected = () => assert.fail("SSR must not invoke session operations");
const inventory: Inventory<LiveInventoryRequest> = {
  getSession: unexpected, listClients: unexpected, getDevice: unexpected, myLogins: unexpected,
};
type ShellProps = ComponentProps<typeof Shell.ManagementShell>;

function render(overrides: Partial<ShellProps> = {}) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { location: { hash: "#/manage/organization" } },
  });
  try {
    return renderToStaticMarkup(createElement(shell.ManagementShell, {
      inventory, sessionRevision, onSignIn: unexpected, onLogout: unexpected,
      liveSession: { kind: "ready", data: account, refreshing: false },
      ...overrides,
    } as ShellProps));
  } finally {
    if (original) Object.defineProperty(globalThis, "window", original);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("live console shows the collapsed login panel for both roles and keeps revision out of markup", () => {
  for (const data of [account, { ...account, principal: { ...account.principal, role: "admin" as const } }]) {
    const markup = render({ liveSession: { kind: "ready", data, refreshing: false } });
    assert.match(markup, /data-testid="my-logins-toggle" aria-expanded="false"/);
    assert.doesNotMatch(markup, /data-testid="my-logins-(refresh|count|revoke|confirm|cancel)"/);
    assert.doesNotMatch(markup, /data-testid="my-logins-uncertain"/);
    assert.ok(!markup.includes(sessionRevision));
  }
});

test("blocked, checking and unavailable login controls stay out of SSR output", () => {
  for (const state of [
    { sessionRevision: undefined },
    { liveSession: undefined },
    { liveSession: { kind: "loading" } },
    { liveSession: { kind: "ready", data: account, refreshing: true }, backgroundCheck: true },
    { blocked: { kind: "checking" } },
    { inventory: { ...inventory, myLogins: undefined } },
  ] satisfies Partial<ShellProps>[]) {
    assert.doesNotMatch(render(state), /data-testid="my-logins-(toggle|uncertain)"/);
  }
});

test("a stale login notice renders collapsed without exposing the session revision", () => {
  const markup = renderToStaticMarkup(createElement(panel.MyLogins, {
    scopeRevision: account.scopeRevision, sessionRevision, needsRead: true,
    read: unexpected, onRead: unexpected, onStale: unexpected, onAccessError: unexpected,
  }));
  assert.match(markup, /role="status"[^>]*>로그인 상태가 바뀌었습니다/);
  assert.doesNotMatch(markup, /data-testid="my-logins-uncertain"/);
  assert.ok(!markup.includes(sessionRevision));
});

test("an uncertain login outcome shows a collapsed status without exposing revisions or controls", () => {
  const markup = renderToStaticMarkup(createElement(panel.MyLogins, {
    scopeRevision: account.scopeRevision, sessionRevision, needsRead: false,
    uncertain: true, onRevokeStart: unexpected,
    read: unexpected, onRead: unexpected, onStale: unexpected, onAccessError: unexpected,
  }));
  assert.match(markup, /data-testid="my-logins-toggle" aria-expanded="false"/);
  assert.match(markup, /<p(?=[^>]*\brole="status")(?=[^>]*\bdata-testid="my-logins-uncertain")[^>]*>[^<]*종료 결과[^<]*다시 조회[^<]*<\/p>/);
  assert.doesNotMatch(markup, /data-testid="my-logins-(refresh|count|revoke|confirm|cancel)"/);
  assert.ok(!markup.includes(sessionRevision));
  assert.ok(!markup.includes(account.scopeRevision));
});

test("closing the panel preserves access errors and discards late success and conflicts", () => {
  const controller = new AbortController();
  const { signal } = controller;
  const success = { ok: true, data: {
    scopeRevision: account.scopeRevision, revision: "revision", startedAt: account.syncedAt,
    otherCount: 0, latestOtherAt: null, revokedCount: 1,
  } } as const;
  const stale = { ok: false, error: { status: 409, code: "stale-logins" } } as const;
  assert.equal(panel.handleLoginResult(success, signal, unexpected), success);
  assert.equal(panel.handleLoginResult(stale, signal, unexpected), stale);
  controller.abort();
  assert.equal(panel.handleLoginResult(success, signal, unexpected), null);
  assert.equal(panel.handleLoginResult(stale, signal, unexpected), null);
  for (const error of [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const) {
    const reported: unknown[] = [];
    assert.equal(panel.handleLoginResult({ ok: false, error }, signal, value => reported.push(value)), null);
    assert.deepEqual(reported, [error]);
  }
});
