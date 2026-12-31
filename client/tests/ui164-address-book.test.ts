import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  addressBookTrashReader, scopedAddressBookTrash, validAddressBookRestoreReceipt,
  type AddressBookRestoreCommand, type AddressBookTrashSnapshot,
} from "../management/addressBookTrash.ts";
import type { ManagementSession } from "../src/components/management/contracts.ts";
import { createTestServer } from "./vite-test-cache.ts";

let vite: Awaited<ReturnType<typeof createTestServer>> | undefined;
type TeamBookModule = typeof import("../src/components/management/TeamBook.tsx");
let TeamBook: TeamBookModule["TeamBook"];

before(async () => {
  vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    oxc: { jsx: { runtime: "automatic" } },
  });
  const component: TeamBookModule = await vite.ssrLoadModule("/src/components/management/TeamBook.tsx");
  TeamBook = component.TeamBook;
});

after(async () => { await vite?.close(); });

const asOf = "2026-12-28T00:00:00.000Z";
const site = { id: "synthetic-site", label: "합성 사업장" };
const admin: ManagementSession = {
  organization: { id: "synthetic-org", label: "합성 조직" },
  principal: { id: "synthetic-admin", label: "합성 관리자", role: "admin" },
  permissions: { organization: true, clients: true },
  teamBookSupported: true,
  scopeRevision: "synthetic-revision",
  syncedAt: asOf,
  scope: { sites: [site, { id: "other-site", label: "다른 사업장" }], groups: [], os: [] },
};
const viewer: ManagementSession = { ...admin, principal: { ...admin.principal, role: "viewer" } };
const scope = {
  accountInstance: "login-one", organizationId: admin.organization.id, memberId: admin.principal.id,
  scopeRevision: admin.scopeRevision, siteIds: [site.id],
};
const record = {
  relayId: "relay-a", code: "1234", binding: "10000000-0000-4000-8000-000000000001",
  siteId: site.id, groupId: null, generation: 1, scopeEpoch: 2, editVersion: "a".repeat(64),
  recoverUntil: 200,
};
const snapshot: AddressBookTrashSnapshot = { scope, records: [record] };
const reader = {
  addressBookTrash: async () => ({ ok: true as const, data: snapshot }),
  restoreAddressBook: async (command: AddressBookRestoreCommand) => ({
    scopeEpoch: command.target.scopeEpoch + 1, editVersion: "b".repeat(64),
  }),
};

function render(overrides: Record<string, unknown> = {}) {
  return renderToStaticMarkup(createElement(TeamBook, {
    id: null,
    checking: false,
    session: admin,
    inventory: { teamBook: async () => assert.fail("collapsed address book must not fetch") },
    onAccessError: () => {},
    ...overrides,
  } as Parameters<typeof TeamBook>[0]));
}

test("scoped reader snapshot is accepted only inside the current admin scope", () => {
  const expected = {
    organizationId: admin.organization.id, memberId: admin.principal.id,
    scopeRevision: admin.scopeRevision, siteIds: admin.scope.sites.map(option => option.id),
  };
  assert.equal(scopedAddressBookTrash(snapshot, expected), snapshot);
  assert.equal(scopedAddressBookTrash({ ...snapshot, scope: { ...scope, siteIds: ["other-site"] } }, expected)?.scope.siteIds[0], "other-site");
  for (const invalid of [
    null, [], { scope, records: "not-array" },
    { ...snapshot, scope: { ...scope, accountInstance: " " } },
    { ...snapshot, scope: { ...scope, organizationId: "other-org" } },
    { ...snapshot, scope: { ...scope, memberId: "other-member" } },
    { ...snapshot, scope: { ...scope, scopeRevision: "old-revision" } },
    { ...snapshot, scope: { ...scope, siteIds: ["outside-site"] } },
    { ...snapshot, scope: { ...scope, siteIds: ["outside-site", site.id] } },
    { ...snapshot, verifiedLabels: new Map() },
  ]) assert.equal(scopedAddressBookTrash(invalid, expected), null, JSON.stringify(invalid));
});

test("reader requires both scoped lookup and restore operations", () => {
  assert.ok(addressBookTrashReader(reader));
  assert.equal(addressBookTrashReader({ addressBookTrash: reader.addressBookTrash }), null);
  assert.equal(addressBookTrashReader({ restoreAddressBook: reader.restoreAddressBook }), null);
  assert.equal(addressBookTrashReader(null), null);
});

test("restore receipt must advance exactly one scope epoch and replace the edit version", () => {
  const command: AddressBookRestoreCommand = {
    action: "restore", target: {
      relayId: record.relayId, code: record.code, binding: record.binding, siteId: record.siteId,
      groupId: null, generation: 1, scopeEpoch: 2,
    },
    editVersion: record.editVersion, scopeRevision: admin.scopeRevision,
  };
  assert.equal(validAddressBookRestoreReceipt(command, { scopeEpoch: 3, editVersion: "b".repeat(64) }), true);
  for (const receipt of [
    null, { scopeEpoch: 2, editVersion: "b".repeat(64) },
    { scopeEpoch: 4, editVersion: "b".repeat(64) },
    { scopeEpoch: 3, editVersion: record.editVersion },
    { scopeEpoch: 3, editVersion: "B".repeat(64) },
    { scopeEpoch: 3, editVersion: "b".repeat(63) },
  ]) assert.equal(validAddressBookRestoreReceipt(command, receipt), false, JSON.stringify(receipt));
});

test("trash toggle appears only when an actual scoped reader is available", () => {
  assert.doesNotMatch(render(), /address-book-trash-toggle|주소록 휴지통/);
  const html = render({ inventory: { teamBook: async () => assert.fail("collapsed address book must not fetch"), ...reader } });
  assert.match(html, /data-testid="address-book-trash-toggle"/);
  assert.match(html, /주소록 휴지통/);
  assert.match(html, /data-testid="team-book-toggle"/);
  assert.doesNotMatch(html, /복구 항목 #|복구 검토/);
});

test("trash toggle stays hidden for viewers, device-scoped panels, and partial readers", () => {
  assert.doesNotMatch(render({ session: viewer, inventory: reader }), /address-book-trash-toggle/);
  assert.doesNotMatch(render({ id: "synthetic-device", inventory: reader }), /address-book-trash-toggle/);
  assert.doesNotMatch(render({
    inventory: { teamBook: async () => assert.fail("no fetch"), addressBookTrash: reader.addressBookTrash },
  }), /address-book-trash-toggle/);
  assert.doesNotMatch(render({ session: { ...admin, permissions: { ...admin.permissions, organization: false } },
    inventory: reader }), /address-book-trash-toggle/);
});

test("reader support is independent of the active team-book capability flag", () => {
  const html = render({
    session: { ...admin, teamBookSupported: undefined },
    inventory: reader,
  });
  assert.match(html, /data-testid="address-book-trash-toggle"/);
  assert.doesNotMatch(html, /data-testid="team-book-toggle"/);
});
