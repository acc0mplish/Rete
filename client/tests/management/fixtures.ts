import {
  classifyReport, MAX_PAGE_SIZE, outageForSite, previewAccess, registeredTotal, REPORT_STATES,
  scopedDevice,
} from "../../src/components/management/contracts.ts";
import type {
  ClientFilters, ClientQuery, CollectionOutage, CreateInventory, DeviceRecord, DeviceRow, GroupOption,
  InventoryError, InventoryOperation, InventoryRequest, InventoryResult, InventoryScenario, Observation,
  Option, Os, ScopeOptions,
} from "../../src/components/management/contracts.ts";

const asOf = "2026-12-27T00:30:00.000Z";
const lastConfirmedAt = "2026-12-27T00:26:00.000Z";
const previousReportAt = "2026-12-27T00:25:00.000Z";
const osOptions: readonly Option<Os>[] = [
  { id: "windows", label: "Windows" },
  { id: "macos", label: "macOS" },
  { id: "linux", label: "Linux" },
];
const workplaces = {
  primary: [
    ["서울 운영센터", "운영지원팀", "서비스관제팀"],
    ["대전 기술센터", "장비지원팀", "검증운영팀"],
    ["부산 물류센터", "입출고팀", "시설운영팀"],
  ],
  alternate: [
    ["광주 지원센터", "현장지원팀", "전산운영팀"],
    ["인천 물류센터", "물류지원팀", "설비운영팀"],
  ],
};
const deviceNames = ["접수 단말", "관제 워크스테이션", "검수 단말", "시설 점검 단말"];
const reportAges = [
  180, 181, 900, 901, null, 60,
  ...Array<number>(1058).fill(90),
  ...Array<number>(98).fill(300),
  ...Array<number>(39).fill(1200),
  ...Array<null>(11).fill(null),
];
const missing = { kind: "missing", reason: "not-collected", observedAt: null } as const;
const collator = new Intl.Collator("ko", { numeric: true });

function observed<Value>(value: Value, observedAt: string): Observation<Value> {
  return { kind: "observed", value, observedAt };
}

function makeDataset(scope: InventoryScenario["scope"]) {
  const sites = workplaces[scope].map(([label], index) => ({ id: `${scope}-site-${index + 1}`, label }));
  const groups = sites.flatMap((site, index) =>
    workplaces[scope][index].slice(1).map((label, groupIndex) => ({
      id: `${site.id}-group-${groupIndex + 1}`, siteId: site.id, label,
    })),
  );
  const outage = { site: sites[0], lastConfirmedAt };
  const rows: DeviceRow[] = Array.from({ length: scope === "primary" ? reportAges.length : 36 }, (_, index) => {
    const site = sites[index % sites.length];
    const group = index % 11 === 10 ? null : groups[(index % sites.length) * 2 + (Math.floor(index / sites.length) % 2)];
    const number = String(index + 1).padStart(4, "0");
    const age = index < 6 ? reportAges[index] : reportAges[6 + ((index - 6) * 139) % (reportAges.length - 6)];
    const lastReportAt = age === null ? null : new Date(Date.parse(asOf) - age * 1000).toISOString();
    return {
      id: `${scope}-installation-${number}`,
      name: index < 2 ? "공용 운영 단말" : `운영 ${number} · ${deviceNames[index % deviceNames.length]}`,
      alias: site.id === "primary-site-1" ? `서울 업무 단말 ${number}` : index % 3 === 0 ? `업무 단말 ${number}` : null,
      site, group, owner: index % 7 === 6 ? null : group?.label ?? "현장 운영팀",
      os: osOptions[Math.floor(index / sites.length) % osOptions.length].id,
      version: `2.${1 + index % 4}.${index % 12}`,
      lastReportAt,
      reportState: classifyReport(lastReportAt, { kind: "collecting", asOf }),
    };
  });
  const planned = Array.from({ length: scope === "primary" ? 20 : 3 }, (_, index) => groups[index % groups.length]);
  return { sites, groups, rows, planned, outage };
}

const datasets = { primary: makeDataset("primary"), alternate: makeDataset("alternate") };

function scopeOptions(scenario: InventoryScenario): ScopeOptions {
  if (scenario.session === "viewer" && scenario.scope === "alternate") {
    return { sites: [{ id: "alternate-site-new", label: "신규 사업장" }], groups: [], os: osOptions };
  }
  const { sites, groups } = datasets[scenario.scope];
  const visibleSites = scenario.session === "viewer" ? sites.slice(0, 1) : sites;
  return { sites: visibleSites, groups: groups.filter(group => visibleSites.some(site => site.id === group.siteId)), os: osOptions };
}

function visibleRows(scenario: InventoryScenario, scope: ScopeOptions): readonly DeviceRow[] {
  return datasets[scenario.scope].rows.filter(row => scope.sites.some(site => site.id === row.site.id));
}

function withOutage(row: DeviceRow, collection: readonly CollectionOutage[]): DeviceRow {
  const outage = outageForSite(collection, row.site);
  if (outage === null) return row;

  const reportedAfterSnapshot = row.lastReportAt !== null && row.lastReportAt > lastConfirmedAt;
  const newlyRegistered = reportedAfterSnapshot && row.id.endsWith("-0001");
  const lastReportAt = reportedAfterSnapshot
    ? newlyRegistered ? null : previousReportAt
    : row.lastReportAt;
  const lastConfirmedState = newlyRegistered
    ? null
    : classifyReport(lastReportAt, { kind: "collecting", asOf: lastConfirmedAt });
  return {
    ...row, lastReportAt, reportState: classifyReport(lastReportAt, { kind: "outage", lastConfirmedState }),
  };
}

function collectionFor(scenario: InventoryScenario, scope: ScopeOptions): readonly CollectionOutage[] {
  const { outage } = datasets[scenario.scope];
  return scenario.outage && scope.sites.some(site => site.id === outage.site.id) ? [outage] : [];
}

function makeRecord(
  row: DeviceRow, collection: readonly CollectionOutage[], session: InventoryScenario["session"],
): DeviceRecord {
  const device = withOutage(row, collection);
  const receivedAt = device.lastReportAt;
  return {
    ...device,
    collectionOutage: outageForSite(collection, device.site),
    profile: receivedAt === null ? missing : observed("관리형 설치", receivedAt),
    capabilities: [
      { id: "diagnostics", label: "설치 진단", available: receivedAt === null ? missing : observed(true, receivedAt) },
      { id: "display", label: "화면 보고", available: device.os === "linux"
        ? { kind: "missing", reason: "unsupported", observedAt: receivedAt }
        : receivedAt === null ? missing : observed(false, receivedAt) },
    ],
    lastError: receivedAt === null ? missing : observed(
      device.reportState === "delayed" || device.reportState === "long-unreported"
        ? { message: "정기 보고가 지연되었습니다.", nextStep: "기기의 연결과 보고 설정을 확인하세요." }
        : null,
      receivedAt,
    ),
    history: session === "viewer" ? { kind: "missing", reason: "forbidden", observedAt: null }
      : receivedAt === null ? missing : observed([{ receivedAt, summary: "설치 상태 보고 수신" }], receivedAt),
  };
}

function failure(error: InventoryError): InventoryResult<never> {
  return { ok: false, error };
}

const abortError = () => new DOMException("요청이 취소되었습니다.", "AbortError");

async function waitForRequest(delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw abortError();
  if (delayMs > 0) {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", abort);
        resolve();
      }, delayMs);
      const abort = () => {
        clearTimeout(timer);
        reject(abortError());
      };
      signal?.addEventListener("abort", abort, { once: true });
    });
  }
}

function validQuery(query: ClientQuery, scope: ScopeOptions): boolean {
  const group = scope.groups.find(option => option.id === query.group);
  return typeof query.q === "string"
    && (query.site === null || scope.sites.some(site => site.id === query.site))
    && (query.group === null || (group !== undefined && (query.site === null || group.siteId === query.site)))
    && (query.os === null || scope.os.some(option => option.id === query.os))
    && (query.status === null || REPORT_STATES.includes(query.status))
    && ["name", "lastReportAt", "version"].includes(query.sort?.by)
    && ["asc", "desc"].includes(query.sort?.direction)
    && (query.cursor === null || typeof query.cursor === "string")
    && Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= MAX_PAGE_SIZE;
}

function matchesScope(record: { siteId: string; groupId: string | null }, filters: ClientFilters): boolean {
  return (filters.site === null || record.siteId === filters.site)
    && (filters.group === null || record.groupId === filters.group);
}

function filteredRows(rows: readonly DeviceRow[], filters: ClientFilters, search: string): DeviceRow[] {
  return rows.filter(row =>
    matchesScope({ siteId: row.site.id, groupId: row.group?.id ?? null }, filters)
    && (filters.os === null || row.os === filters.os)
    && [row.name, row.alias, row.owner, row.version].some(value => value !== null && normalizeSearch(value).includes(search)),
  );
}

function normalizeSearch(value: string): string {
  return value.trim().normalize("NFC").toLowerCase();
}

function compareRows(left: DeviceRow, right: DeviceRow, sort: ClientFilters["sort"]): number {
  const primary = collator.compare(left[sort.by] ?? "", right[sort.by] ?? "");
  return (sort.direction === "asc" ? primary : -primary) || collator.compare(left.id, right.id);
}

function countPlanned(groups: readonly GroupOption[], planned: readonly GroupOption[], filters: ClientFilters): number {
  return planned.filter(group => groups.includes(group)
    && matchesScope({ siteId: group.siteId, groupId: group.id }, filters)).length;
}

async function accessRequest(scenario: InventoryScenario, request: InventoryRequest, operation: InventoryOperation) {
  const { signal } = request;
  await waitForRequest(scenario.delayMs, signal);
  if (signal?.aborted) throw abortError();
  const access = previewAccess(scenario.session, operation === "me" ? undefined : "clients");
  if (!access.ok) return access;
  if (scenario.fail === operation) return failure({ status: 503, code: "unavailable" });
  return access;
}

export const createInventory: CreateInventory = () => ({
  async getSession(request) {
    const scenario = { ...request.scenario };
    const access = await accessRequest(scenario, request, "me");
    if (!access.ok) return access;

    return {
      ok: true,
      data: {
        organization: { id: scenario.scope, label: scenario.scope === "primary" ? "가온 통합운영" : "다온 현장지원" },
        principal: scenario.session === "admin"
          ? { id: "preview-admin", label: "운영 관리 계정", role: "조직 관리자" }
          : { id: "preview-viewer", label: "현장 조회 계정", role: "기기 조회자" },
        permissions: access.data,
        scopeRevision: scenario.scopeRevision,
        scope: scopeOptions(scenario),
        syncedAt: asOf,
      },
    };
  },

  async listClients(query, request) {
    const scenario = { ...request.scenario };
    const revision = request.scopeRevision;
    const filters = { ...query, sort: { ...query.sort } };
    const access = await accessRequest(scenario, request, "clients");
    if (!access.ok) return access;

    const scope = scopeOptions(scenario);
    if (revision !== scenario.scopeRevision) {
      return filters.cursor === null
        ? failure({ status: 403, code: "forbidden" })
        : failure({ status: 400, code: "cursor-expired" });
    }
    if (!validQuery(filters, scope)) return failure({ status: 400, code: "invalid-query" });

    const { cursor, group, limit, os, q, site, sort, status } = filters;
    const search = normalizeSearch(q);
    const binding = JSON.stringify([
      scenario.session, scenario.scope, revision, scenario.outage, asOf,
      search, site, group, os, status, sort.by, sort.direction, limit,
    ]);
    const offset = cursor === null ? 0 : Number(cursor.slice(0, cursor.indexOf(":")));
    if (cursor !== null && (!Number.isSafeInteger(offset) || offset < limit || offset % limit !== 0
      || cursor !== `${offset}:${binding}`)) {
      return failure({ status: 400, code: "cursor-expired" });
    }

    const collection = collectionFor(scenario, scope);
    const rows = filteredRows(visibleRows(scenario, scope), filters, search).map(row => withOutage(row, collection));
    const counts = { normal: 0, delayed: 0, "long-unreported": 0, "never-reported": 0, pending: 0 };
    for (const row of rows) counts[row.reportState] += 1;
    const total = registeredTotal(counts, status);
    if (cursor !== null && offset >= total) return failure({ status: 400, code: "cursor-expired" });

    const items = rows.filter(row => status === null || row.reportState === status)
      .sort((left, right) => compareRows(left, right, sort)).slice(offset, offset + limit);
    const nextOffset = offset + items.length;
    return {
      ok: true,
      data: {
        asOf, scopeRevision: revision, collection, counts,
        planned: countPlanned(scope.groups, datasets[scenario.scope].planned, filters),
        total, items, nextCursor: nextOffset < total ? `${nextOffset}:${binding}` : null,
      },
    };
  },

  async getDevice(id, request) {
    const scenario = { ...request.scenario };
    const revision = request.scopeRevision;
    const access = await accessRequest(scenario, request, "detail");
    if (!access.ok) return access;
    if (revision !== scenario.scopeRevision) return failure({ status: 404, code: "not-found" });

    const scope = scopeOptions(scenario);
    const result = scopedDevice(visibleRows(scenario, scope), id);
    if (!result.ok) return result;
    const device = makeRecord(result.data, collectionFor(scenario, scope), scenario.session);
    return { ok: true, data: { scopeRevision: revision, device } };
  },
});
