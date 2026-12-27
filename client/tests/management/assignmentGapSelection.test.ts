import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  ClientFilters, ClientPage, DeviceRow, Inventory, InventoryResult, LiveInventoryRequest,
} from "../../src/components/management/contracts.ts";
import { collectSelection, shouldClearAssignmentSelection } from "../../src/components/management/querySelection.ts";

const filters: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null, assignmentGap: "tags",
  sort: { by: "name", direction: "asc" },
};
const scopeRevision = "rev-1";
const row: DeviceRow = {
  id: "a", name: "PC", alias: null, editVersion: "v1", site: { id: "site1", label: "Site" },
  group: null, owner: null, tags: [], os: "macos", version: "1.0.0", lastReportAt: null,
  reportState: "never-reported",
};
const first: ClientPage = {
  asOf: "2026-12-27T00:00:00Z", scopeRevision, collection: [], assignmentGap: "tags",
  counts: { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 2, pending: 0 },
  planned: 0, total: 2, items: [row], nextCursor: "next",
};
const secondRow = { ...row, id: "b" };
const second: ClientPage = { ...first, items: [secondRow], nextCursor: null };

test("select all requires every page to match the assignment gap", async () => {
  const pages: readonly [ClientPage, ClientPage][] = [
    [first, second],
    [{ ...first, assignmentGap: undefined }, second],
    [first, { ...second, assignmentGap: "any" }],
    [first, { ...second, planned: 1 }],
    [first, { ...second, items: [{ ...secondRow, tags: undefined }] }],
  ];
  for (const [index, [initial, later]] of pages.entries()) {
    const cursors: (string | null)[] = [];
    const inventory: Inventory<LiveInventoryRequest> = {
      async listClients(query) {
        assert.equal(query.assignmentGap, "tags");
        cursors.push(query.cursor);
        return { ok: true, data: query.cursor === null ? initial : later };
      },
      async getSession() { assert.fail("Unexpected getSession"); },
      async getDevice() { assert.fail("Unexpected getDevice"); },
    };
    assert.deepEqual(await collectSelection(inventory, filters, { scopeRevision }), index === 0
      ? { ok: true, data: [row, secondRow] }
      : { ok: false, error: { status: 503, code: "unavailable", assignmentMismatch: true } });
    assert.deepEqual(cursors, index === 1 ? [null] : [null, "next"]);
  }
});

test("select all preserves access errors and rejects unsolicited assignment gap echoes", async () => {
  const inventory: Inventory<LiveInventoryRequest> = {
    async listClients() { return response; },
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
  let response: InventoryResult<ClientPage> = { ok: false, error: { status: 401, code: "unauthenticated" } };
  assert.equal(await collectSelection(inventory, filters, { scopeRevision }), response);
  response = { ok: true, data: { ...first, assignmentGap: undefined, scopeRevision: "other" } };
  assert.deepEqual(await collectSelection(inventory, filters, { scopeRevision }),
    { ok: false, error: { status: 403, code: "forbidden" } });
  response = { ok: true, data: first };
  assert.deepEqual(await collectSelection(inventory, { ...filters, assignmentGap: null }, { scopeRevision }),
    { ok: false, error: { status: 503, code: "unavailable", assignmentMismatch: true } });
});

test("unfiltered selection clears on a second-page assignment mismatch but survives ordinary outages", async () => {
  const unfiltered = { ...filters, assignmentGap: null };
  const inventory: Inventory<LiveInventoryRequest> = {
    async listClients({ cursor }) {
      return { ok: true, data: cursor === null ? { ...first, assignmentGap: undefined } : second };
    },
    async getSession() { assert.fail("Unexpected getSession"); },
    async getDevice() { assert.fail("Unexpected getDevice"); },
  };
  const result = await collectSelection(inventory, unfiltered, { scopeRevision });
  assert.equal(result.ok, false);
  assert.equal(shouldClearAssignmentSelection(unfiltered, { ...result.error }), true);
  const outage = { status: 503, code: "unavailable" } as const;
  assert.equal(shouldClearAssignmentSelection(unfiltered, outage), false);
  assert.equal(shouldClearAssignmentSelection(filters, outage), true);
});
