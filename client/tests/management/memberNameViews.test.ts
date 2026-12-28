import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import type {
  InventoryError, InventoryResult, ManagementSession, MemberScopePage, MemberScopeQuery,
} from "../../src/components/management/contracts.ts";

let vite: ViteDevServer | undefined;
let scopes: typeof import("../../src/components/management/MemberScopes.tsx");
let nameView: typeof import("../../src/components/management/MemberNameField.tsx");

before(async () => {
  vite = await createServer({
    root: fileURLToPath(new URL("../../", import.meta.url)),
    configFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  scopes = await vite.ssrLoadModule("/src/components/management/MemberScopes.tsx") as typeof scopes;
  nameView = await vite.ssrLoadModule("/src/components/management/MemberNameField.tsx") as typeof nameView;
});

after(async () => { await vite?.close(); });

const target = { device: "synthetic-device", generation: 2, siteId: "synthetic-site" };
const session: ManagementSession = {
  organization: { id: "synthetic-org", label: "합성 조직" },
  principal: { id: "synthetic-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  scopeRevision: "synthetic-revision",
  syncedAt: "2026-12-28T00:00:00.000Z",
  scope: { sites: [{ id: target.siteId, label: "합성 사업장" }], groups: [], os: [] },
};
const unexpected = () => assert.fail("unexpected request or callback");
const deviceReaders = { target, onRefreshDetail: unexpected };
const modes = [undefined, deviceReaders] as const;
const filters = { role: "viewer", siteId: null, member: null } as const;
const name = "한AL".normalize("NFD");
const page: MemberScopePage = {
  ...filters,
  scopeRevision: session.scopeRevision,
  counts: { admin: 0, viewer: 1 },
  items: [{ id: "synthetic-viewer", label: "합성 한alpha", role: "viewer", siteIds: [target.siteId] }],
  nextCursor: null,
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } };

test("SSR renders a controlled display-name search field", () => {
  const html = renderToStaticMarkup(createElement(nameView.MemberNameField, {
    value: "합성 <&>", onChange: unexpected,
  }));
  assert.match(html, /표시 이름 \(부분 일치\)/);
  assert.match(html, /class="[^"]*\brm-member-name\b/);
  const input = html.match(/<input\b[^>]*data-testid="member-scopes-name"[^>]*>/)?.[0];
  assert.ok(input);
  assert.match(input, /\btype="search"/);
  assert.match(input, /\bautocomplete="off"/i);
  assert.match(input, /\bmaxlength="80"/i);
  assert.match(input, /\bvalue="합성 &lt;&amp;&gt;"/);
});

test("SSR keeps both panels collapsed before editing and hides them without organization access", () => {
  for (const mode of modes) {
    const props = { inventory: { listMemberScopes: unexpected }, session, onAccessError: unexpected, deviceReaders: mode };
    const render = (overrides: Partial<typeof props> = {}) =>
      renderToStaticMarkup(createElement(scopes.MemberScopes, { ...props, ...overrides }));
    const toggle = mode ? "device-readers-toggle" : "member-scopes-toggle";
    assert.match(render(), new RegExp(`<button\\b(?=[^>]*data-testid="${toggle}")(?=[^>]*aria-expanded="false")[^>]*>`));
    assert.doesNotMatch(render(), /data-testid="member-scopes-(name|row)"/);
    assert.equal(render({ session: { ...session, principal: { ...session.principal, role: "viewer" } } }), "");
    assert.equal(render({ session: { ...session, permissions: { ...session.permissions, organization: false } } }), "");
  }
});

type Filters = Omit<MemberScopeQuery, "cursor" | "device" | "generation">;

function read(
  mode: typeof modes[number],
  active: Filters,
  result: InventoryResult<MemberScopePage>,
  onAccessError: (error: InventoryError) => void = unexpected,
) {
  const signal = new AbortController().signal;
  return scopes.readMemberScopes({
    session,
    deviceReaders: mode,
    onAccessError,
    inventory: { listMemberScopes: async (query, options) => {
      assert.deepEqual(query, { ...active, ...mode?.target, cursor: null });
      assert.deepEqual(options, { scopeRevision: session.scopeRevision, signal });
      return result;
    } },
  }, active, [null], signal);
}

test("both views accept name-free defaults and require the exact name echo and matching labels", async () => {
  for (const mode of modes) {
    const legacy = { ...page, ...mode?.target };
    const matching = { ...legacy, name };
    const active = { ...filters, name };
    const success = { ok: true, data: matching } as const;
    assert.deepEqual(await read(mode, active, success), success);

    const defaultPage = { ...legacy, role: null };
    const defaultResult = { ok: true, data: defaultPage } as const;
    const defaults = { role: null, siteId: null, member: null };
    assert.deepEqual(await read(mode, defaults, defaultResult), defaultResult);
    assert.deepEqual(await read(mode, defaults, { ok: true, data: { ...defaultPage, name } }), unavailable);

    for (const data of [
      legacy,
      { ...matching, name: name.normalize("NFC").toLowerCase() },
      { ...matching, items: [{ ...matching.items[0], id: "한AL", label: "합성 다른 이름" }] },
    ]) {
      assert.deepEqual(await read(mode, active, { ok: true, data }), unavailable);
    }
  }
});

test("a matching name cannot override the fixed device target", async () => {
  const matching = { ...page, ...target, name };
  for (const change of [
    { device: "synthetic-other-device" },
    { generation: target.generation - 1 },
    { siteId: null },
    { items: [{ ...matching.items[0], role: "viewer" as const, siteIds: [] }] },
  ]) {
    assert.deepEqual(
      await read(deviceReaders, { ...filters, name }, { ok: true, data: { ...matching, ...change } }),
      unavailable,
    );
  }
});

test("name searches propagate authorization errors in both views", async () => {
  const errors = [
    { status: 401, code: "unauthenticated" },
    { status: 403, code: "forbidden" },
  ] as const;
  for (const mode of modes) {
    for (const error of errors) {
      const received: InventoryError[] = [];
      const failure = { ok: false, error } as const;
      assert.deepEqual(await read(mode, { ...filters, name }, failure, value => received.push(value)), failure);
      assert.deepEqual(received, [error]);
    }
  }
});
