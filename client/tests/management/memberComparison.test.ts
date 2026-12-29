import assert from "node:assert/strict";
import { test } from "node:test";
import type { MemberScopeItem } from "../../src/components/management/contracts.ts";
import { compareMemberSites } from "../../src/components/management/memberComparison.ts";

const sites: ReadonlyMap<string, string> = new Map([
  ["서울 2", "본사"],
  ["z", "서부"],
  ["서울", "본사"],
  ["a", "동부"],
  ["café", "지사"],
  ["cafe\u0301", "지사"],
]);

function viewer(id: string, siteIds: readonly string[]): MemberScopeItem {
  return { id, label: "같은 이름", role: "viewer", siteIds };
}

const admin: MemberScopeItem = { id: "관리자 1", label: "같은 이름", role: "admin", siteIds: null };
const emptyViewer = viewer("구성원 0", []);

test("compares exact member and site IDs and keeps map order in every group", () => {
  const left = viewer("구성원 ", ["café", "a", "z", "서울 2"]);
  const right = viewer("구성원", ["cafe\u0301", "서울", "a", "z"]);

  assert.deepEqual(compareMemberSites(left, right, sites), {
    common: ["z", "a"],
    leftOnly: ["서울 2", "café"],
    rightOnly: ["서울", "cafe\u0301"],
  });
  assert.deepEqual(compareMemberSites(right, left, sites), {
    common: ["z", "a"],
    leftOnly: ["서울", "cafe\u0301"],
    rightOnly: ["서울 2", "café"],
  });
});

test("treats admin as all sites and empty viewer assignments as no sites", () => {
  const assigned = viewer("구성원 1", ["a", "서울 2"]);
  const allSites = [...sites.keys()];
  const remaining = ["z", "서울", "café", "cafe\u0301"];

  assert.deepEqual(compareMemberSites(admin, assigned, sites), {
    common: ["서울 2", "a"], leftOnly: remaining, rightOnly: [],
  });
  assert.deepEqual(compareMemberSites(assigned, admin, sites), {
    common: ["서울 2", "a"], leftOnly: [], rightOnly: remaining,
  });
  assert.deepEqual(compareMemberSites(admin, emptyViewer, sites), {
    common: [], leftOnly: allSites, rightOnly: [],
  });
  assert.deepEqual(compareMemberSites(emptyViewer, admin, sites), {
    common: [], leftOnly: [], rightOnly: allSites,
  });
  assert.deepEqual(compareMemberSites(admin, { ...admin, id: "관리자 2" }, sites), {
    common: allSites, leftOnly: [], rightOnly: [],
  });
  assert.deepEqual(compareMemberSites(emptyViewer, assigned, sites), {
    common: [], leftOnly: [], rightOnly: ["서울 2", "a"],
  });
  assert.deepEqual(compareMemberSites(emptyViewer, viewer("구성원 2", []), sites), {
    common: [], leftOnly: [], rightOnly: [],
  });
  assert.deepEqual(compareMemberSites(admin, emptyViewer, new Map()), {
    common: [], leftOnly: [], rightOnly: [],
  });
});

test("rejects the same member ID even when labels and roles differ", () => {
  assert.equal(compareMemberSites(admin, {
    ...emptyViewer, id: admin.id, label: "다른 이름",
  }, sites), null);
});

const invalidScopes: readonly [string, { role: string; siteIds?: unknown }][] = [
  ["unknown role", { role: "owner", siteIds: [] }],
  ["admin with an empty assignment list", { role: "admin", siteIds: [] }],
  ["admin with explicit sites", { role: "admin", siteIds: ["a"] }],
  ["viewer with all sites", { role: "viewer", siteIds: null }],
  ["viewer with missing assignments", { role: "viewer" }],
  ["viewer with non-array assignments", { role: "viewer", siteIds: "a" }],
  ["viewer with a non-string site ID", { role: "viewer", siteIds: [1] }],
  ["viewer with duplicate sites", { role: "viewer", siteIds: ["a", "z", "a"] }],
  ["viewer with an unknown site", { role: "viewer", siteIds: ["a", "서울 2 "] }],
];

for (const [name, scope] of invalidScopes) {
  test(`rejects ${name} on either side`, () => {
    const invalid = { id: "invalid", label: "잘못된 범위", ...scope } as MemberScopeItem;
    assert.equal(compareMemberSites(invalid, admin, sites), null);
    assert.equal(compareMemberSites(admin, invalid, sites), null);
  });
}

test("does not mutate member records, assignment arrays, or the site map", () => {
  const left = Object.freeze(viewer("left", Object.freeze(["a", "서울 2"])));
  const right = Object.freeze(viewer("right", Object.freeze(["서울", "a"])));
  const siteMap = new Map(sites);
  const originalEntries = [...siteMap];

  assert.deepEqual(compareMemberSites(left, right, siteMap), {
    common: ["a"], leftOnly: ["서울 2"], rightOnly: ["서울"],
  });
  assert.deepEqual([...siteMap], originalEntries);
});
