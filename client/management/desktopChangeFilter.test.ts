import assert from "node:assert/strict";
import { test } from "node:test";
import { clientQuery, DESKTOP_CHANGES, DESKTOP_CHANGE_UNAVAILABLE } from "../src/components/management/contracts.ts";
import type { ClientFilters, ClientPage, DeviceRow, Inventory, LiveInventoryRequest } from "../src/components/management/contracts.ts";
import { collectSelection, policyFilterBlocked, shouldClearPolicySelection } from "../src/components/management/querySelection.ts";
import { inventory } from "./inventory.ts";

const filters: ClientFilters = {
  q: "Workstation", site: "east", group: null, os: "macos", status: null,
  sort: { by: "name", direction: "asc" },
};
const active = { ...filters, desktopChange: "version" } as const;
const request = { scopeRevision: "rev-1", signal: new AbortController().signal };
const row: DeviceRow = {
  id: "pc1", name: "Workstation A", editVersion: "v1", alias: null,
  site: { id: "east", label: "East" }, group: null, owner: null, os: "macos",
  version: "1.0.0", lastReportAt: null, reportState: "never-reported",
};
const page: ClientPage = {
  asOf: "2026-12-27T00:00:00Z", scopeRevision: request.scopeRevision, collection: [],
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 1, pending: 0 },
  planned: 2, items: [row], total: 1, nextCursor: null,
};
const matchingRow = { ...row, desktopChange: active.desktopChange };
const filteredPage: ClientPage = {
  ...page, planned: 0, desktopChange: active.desktopChange, items: [matchingRow],
};
const firstPage = { ...filteredPage, total: 2, nextCursor: "next+/=" };
const secondRow = { ...matchingRow, id: "pc2", name: "Workstation B" };
const secondPage = { ...firstPage, nextCursor: null, items: [secondRow] };
const forbidden = { ok: false, error: { status: 403, code: "forbidden" } };

test("listClients omits an unset desktop filter and sends all five values with existing filters", async t => {
  let payload = page;
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => Response.json(payload));
  for (const desktopChange of [undefined, null] as const) {
    const query = clientQuery({ ...filters, desktopChange }, null, 25);
    assert.equal(Object.hasOwn(query, "desktopChange"), false);
    assert.deepEqual(await inventory.listClients({ ...query, desktopChange }, request), { ok: true, data: page });
    const url = new URL(fetch.mock.calls.at(-1)!.arguments[0], "https://rete.invalid");
    assert.equal(url.searchParams.has("desktopChange"), false);
  }

  assert.deepEqual(DESKTOP_CHANGES, ["version", "profile", "terminal", "microphone", "incomparable"]);
  for (const desktopChange of DESKTOP_CHANGES) {
    payload = { ...filteredPage, desktopChange, items: [{ ...row, desktopChange }] };
    const query = clientQuery({ ...filters, desktopChange }, "opaque+/=", 25);
    assert.deepEqual(await inventory.listClients(query, request), { ok: true, data: payload });
    const url = new URL(fetch.mock.calls.at(-1)!.arguments[0], "https://rete.invalid");
    assert.equal(url.pathname, "/api/management/clients");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q: "Workstation", site: "east", os: "macos", sort: "name", direction: "asc",
      limit: "25", desktopChange, cursor: "opaque+/=",
    });
  }
});

test("listClients preserves desktop filter query and authorization errors", async t => {
  let status = 400;
  let code = "invalid-query";
  t.mock.method(globalThis, "fetch", async () => Response.json({ code }, { status }));
  const query = clientQuery(active, null, 25);
  assert.deepEqual(await inventory.listClients(query, request), { ok: false, error: { status, code } });
  code = "cursor-expired";
  assert.deepEqual(await inventory.listClients({ ...query, cursor: "stale" }, request),
    { ok: false, error: { status, code } });
  status = 403;
  code = "forbidden";
  assert.deepEqual(await inventory.listClients(query, request), forbidden);
});

test("listClients rejects missing, forged, and unsolicited desktop change metadata", async t => {
  let payload: unknown;
  t.mock.method(globalThis, "fetch", async () => Response.json(payload));
  const variants = [
    ["ignored filter", page],
    ["wrong page condition", { ...filteredPage, desktopChange: "profile" }],
    ["planned installs", { ...filteredPage, planned: 1 }],
    ["missing row condition", { ...filteredPage, items: [row] }],
    ["null row", { ...filteredPage, items: [null] }],
    ["wrong condition after matching row", {
      ...filteredPage, total: 2, items: [matchingRow, { ...secondRow, desktopChange: "terminal" }],
    }],
  ] as const;
  for (const [label, forged] of variants) {
    payload = forged;
    const result = await inventory.listClients(clientQuery(active, null, 25), request);
    assert.deepEqual(result, DESKTOP_CHANGE_UNAVAILABLE, label);
  }

  for (payload of [
    { ...page, desktopChange: "version" },
    { ...page, desktopChange: null },
    { ...page, items: [matchingRow] },
    { ...page, items: [{ ...row, desktopChange: null }] },
  ]) {
    const result = await inventory.listClients(clientQuery(filters, null, 25), request);
    assert.deepEqual(result, DESKTOP_CHANGE_UNAVAILABLE);
  }
});

test("collectSelection validates desktop metadata on every page even with another inventory", async () => {
  let lastPage: ClientPage = secondPage;
  const cursors: (string | null)[] = [];
  const source: Inventory<LiveInventoryRequest> = {
    async listClients(query) {
      assert.equal(query.desktopChange, active.desktopChange);
      assert.equal(query.site, filters.site);
      cursors.push(query.cursor);
      return { ok: true, data: query.cursor === null ? firstPage : lastPage };
    },
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
  assert.deepEqual(await collectSelection(source, active, request), { ok: true, data: [matchingRow, secondRow] });
  assert.deepEqual(cursors, [null, firstPage.nextCursor]);

  for (lastPage of [
    { ...secondPage, desktopChange: "profile" },
    { ...secondPage, planned: 1 },
    { ...secondPage, items: [{ ...secondRow, desktopChange: "profile" }] },
  ]) {
    cursors.length = 0;
    const result = await collectSelection(source, active, request);
    assert.deepEqual(result, DESKTOP_CHANGE_UNAVAILABLE);
    assert.deepEqual(cursors, [null, firstPage.nextCursor]);
  }
});

test("collectSelection discards earlier rows after permission or scope revision changes", async t => {
  let lastResponse: () => Response;
  const fetch = t.mock.method(globalThis, "fetch", async (input: string) => {
    const { searchParams } = new URL(input, "https://rete.invalid");
    return searchParams.has("cursor") ? lastResponse() : Response.json(firstPage);
  });

  for (lastResponse of [
    () => Response.json({ code: "forbidden" }, { status: 403 }),
    () => Response.json({ ...secondPage, scopeRevision: "rev-2" }),
  ]) {
    fetch.mock.resetCalls();
    assert.deepEqual(await collectSelection(inventory, active, request), forbidden);
    const urls = fetch.mock.calls.map(call => new URL(call.arguments[0], "https://rete.invalid"));
    assert.deepEqual(urls.map(url => url.searchParams.get("cursor")), [null, firstPage.nextCursor]);
    assert.deepEqual(urls.map(url => url.searchParams.get("desktopChange")), ["version", "version"]);
  }
});

test("loss of policy access blocks an active desktop filter until it is cleared", () => {
  assert.equal(policyFilterBlocked(active, true), false);
  assert.equal(policyFilterBlocked(active, false), true);
  const reset = { ...active, desktopChange: null };
  assert.equal(policyFilterBlocked(reset, false), false);
  assert.deepEqual(clientQuery(reset, null, 25), clientQuery(filters, null, 25));

  assert.equal(shouldClearPolicySelection(active, { status: 503, code: "unavailable" }), true);
  assert.equal(shouldClearPolicySelection(reset, DESKTOP_CHANGE_UNAVAILABLE.error), true);
  assert.equal(shouldClearPolicySelection(reset, { status: 503, code: "unavailable" }), false);
});
