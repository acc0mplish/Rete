import assert from "node:assert/strict";
import { test } from "node:test";
import { activeFilters, removeFilter } from "../../src/components/management/activeFilters.ts";
import type { ClientFilters, ScopeOptions } from "../../src/components/management/contracts.ts";

const empty: ClientFilters = {
  q: "", site: null, group: null, os: null, status: null, sort: { by: "version", direction: "desc" },
};
const scope: ScopeOptions = {
  sites: [{ id: "east", label: "동부" }, { id: "west", label: "서부" }],
  groups: [
    { id: "east-ops", label: "운영", siteId: "east" },
    { id: "west-ops", label: "운영", siteId: "west" },
  ],
  os: [{ id: "linux", label: "Linux" }],
};
const filters: ClientFilters = Object.freeze({
  ...empty, q: "회의실", site: "east", group: "east-ops", os: "linux", status: "delayed",
  reportMode: "suspended", versionState: "below", feature: "terminal", featureStatus: "policy-blocked",
  policyReport: "terminal:deny", assignmentGap: "owner",
});

test("summarizes active filters in order with shared labels and site context", () => {
  assert.deepEqual(activeFilters(filters, scope, true, true), [
    { key: "q", label: "검색어: 회의실" },
    { key: "site", label: "사업장: 동부" },
    { key: "group", label: "그룹: 운영 · 동부" },
    { key: "os", label: "OS: Linux" },
    { key: "status", label: "보고 상태: 보고 지연" },
    { key: "reportMode", label: "관리 보고: 정지" },
    { key: "versionState", label: "버전 목표 상태: 목표 미달" },
    { key: "feature", label: "기능: 터미널" },
    { key: "featureStatus", label: "기능 보고 상태: 정책 차단" },
    { key: "policyReport", label: "보고된 정책: 터미널 · 차단" },
    { key: "assignmentGap", label: "분류 배정 상태: 담당자 미배정" },
  ]);
});

test("omits empty filters and sort while allowing whitespace-only search removal", () => {
  assert.deepEqual(activeFilters(empty, scope, true, true), []);
  const whitespace = { ...empty, q: " \t " };
  assert.deepEqual(activeFilters(whitespace, scope, true, true), [{ key: "q", label: "검색어: 공백" }]);
  assert.deepEqual(removeFilter(whitespace, "q"), empty);
});

test("limits each administrator filter to its available scope", () => {
  const adminFilters = { ...empty, policyReport: "terminal:deny", assignmentGap: "owner" } as const;
  assert.deepEqual(activeFilters(adminFilters, scope, false, false), []);
  assert.deepEqual(activeFilters(adminFilters, scope, true, false).map(item => item.key), ["policyReport"]);
  assert.deepEqual(activeFilters(adminFilters, scope, false, true).map(item => item.key), ["assignmentGap"]);
});

test("keeps missing scope identifiers out of summary labels", () => {
  assert.deepEqual(activeFilters({ ...empty, site: "stale-site", group: "stale-group", os: "macos" }, scope, true, true), [
    { key: "site", label: "사업장: 확인 불가" },
    { key: "group", label: "그룹: 확인 불가" },
    { key: "os", label: "OS: 확인 불가" },
  ]);
  assert.deepEqual(activeFilters({ ...empty, group: "east-ops" }, { ...scope, sites: [] }, true, true), [
    { key: "group", label: "그룹: 운영 · 확인 불가" },
  ]);
});

test("clears only the requested field and the dependent feature status", () => {
  for (const { key } of activeFilters(filters, scope, true, true)) {
    const next = removeFilter(filters, key);
    assert.deepEqual(next, {
      ...filters, [key]: key === "q" ? "" : null,
      ...(key === "feature" ? { featureStatus: null } : {}),
    });
    assert.equal(next.sort, filters.sort);
  }
});
