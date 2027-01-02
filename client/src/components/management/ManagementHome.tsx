import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { OS_LABELS, REPORT_STATES, REPORT_STATE_LABELS, VERSION_STATES, VERSION_STATE_LABELS, outageForSite, registeredTotal } from "./contracts.ts";
import type {
  ClientFilters, ClientPage, DeviceRow, InventoryError, ManagementHomeProps, ScopeOptions,
} from "./contracts.ts";
import { formatDeviceTags } from "./tags.ts";
import { SiteDiagnostics } from "./SiteDiagnostics.tsx";
import { FeatureFilter, FeatureReport } from "./FeatureFilter.tsx";
import { ReportModeFilter } from "./ReportModeFilter.tsx";
import { VersionSourceFilter } from "./VersionSourceFilter.tsx";
import { PolicyReportFilter } from "./PolicyReportFilter.tsx";
import { DesktopChangeFilter } from "./DesktopChangeFilter.tsx";
import { PreflightChangeFilter } from "./PreflightChangeFilter.tsx";
import { CertificateStateFilter } from "./CertificateStateFilter.tsx";
import { CERTIFICATE_STATE_LABELS, DESKTOP_CHANGE_LABELS, PREFLIGHT_CHANGE_LABELS } from "./filterLabels.ts";
import { AssignmentGapFilter } from "./AssignmentGapFilter.tsx";
import { GroupVersionReview } from "./GroupVersionReview.tsx";
import { DeviceNextStep } from "./DeviceGuidance.tsx";
import { ActiveFilterSummary } from "./ActiveFilterSummary.tsx";
import { ReceiptCounts } from "./ReceiptCounts.tsx";
import { activeFilters, removeFilter, VERSION_SOURCE_LABELS, type ActiveFilterKey } from "./activeFilters.ts";
import "./list.css";

const numbers = new Intl.NumberFormat("ko-KR");
const maxSelection = 2_000;
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", month: "2-digit", day: "2-digit", hour: "2-digit",
  minute: "2-digit", hourCycle: "h23",
});

const sortLabels: Record<ClientFilters["sort"]["by"], string> = {
  name: "기기명", version: "보고 버전", lastReportAt: "마지막 보고",
  os: "운영체제", group: "그룹", status: "보고 상태",
};

export function toggleReportFilter(filters: ClientFilters, status: ClientFilters["status"]): ClientFilters {
  return { ...filters, status: filters.status === status ? null : status };
}

export function changeSite(filters: ClientFilters, site: string | null, scope: ScopeOptions): ClientFilters {
  const group = scope.groups.find(option => option.id === filters.group);
  return { ...filters, site, group: group && (site === null || group.siteId === site) ? group.id : null };
}

export function nextSort(sort: ClientFilters["sort"], by: ClientFilters["sort"]["by"]): ClientFilters["sort"] {
  if (sort.by === by) return { by, direction: sort.direction === "asc" ? "desc" : "asc" };
  return { by, direction: by === "lastReportAt" ? "desc" : "asc" };
}

export function pendingSearch(value: string, composing: boolean, lastSent: string): string | null {
  return composing || value === lastSent ? null : value;
}

export function pageSelection(rows: readonly DeviceRow[], ids: readonly string[]) {
  const selected = new Set(ids);
  const count = rows.filter(row => selected.has(row.id)).length;
  return { count, all: rows.length > 0 && count === rows.length, mixed: count > 0 && count < rows.length };
}

function Icon({ name }: { readonly name: "search" | "device" | "previous" | "next" | "warning" }) {
  const paths = {
    search: <><circle cx="10.5" cy="10.5" r="5.5" /><path d="m15 15 4 4" /></>,
    device: <><rect x="3" y="4" width="18" height="12" rx="2" /><path d="M12 16v4m-5 0h10" /></>,
    previous: <path d="m14 6-6 6 6 6" />,
    next: <path d="m10 6 6 6-6 6" />,
    warning: <><circle cx="12" cy="12" r="9" /><path d="M12 7v6m0 3h.01" /></>,
  };
  return <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6"
    strokeLinecap="round" strokeLinejoin="round">{paths[name]}</svg>;
}

function ReportTime({ value }: { readonly value: string | null }) {
  return value === null ? "기록 없음" : <time dateTime={value} title={value}>{timestamps.format(new Date(value))}</time>;
}

function RowStatus({ row, collection }: { readonly row: DeviceRow; readonly collection: ClientPage["collection"] }) {
  const outage = outageForSite(collection, row.site);
  const frozen = outage !== null && row.reportState !== "pending";
  return (
    <>
      {outage && <span className="rm-list-secondary rm-list-status-context">
        {frozen ? "마지막 확인 상태" : "수집 장애"}
      </span>}
      <span className={`rm-list-pill rm-list-${frozen ? "frozen" : row.reportState}`}>
        <i className="rm-list-dot" />{REPORT_STATE_LABELS[row.reportState]}
      </span>
      {row.reportSuspended === true && (
        <span className="rm-list-secondary rm-list-report-suspended" data-testid="report-suspended-row">관리 보고 정지</span>
      )}
    </>
  );
}

function ListError({ error, onRetry, onReset }: {
  readonly error: InventoryError;
  readonly onRetry: () => void;
  readonly onReset: () => void;
}) {
  const errors = {
    "invalid-query": ["조회 조건을 확인해 주세요", "조건을 초기화한 후 다시 검색할 수 있습니다."],
    "cursor-expired": ["목록 페이지가 만료되었습니다", "조회 조건으로 목록을 다시 불러오세요."],
    unauthenticated: ["로그인이 필요합니다", "조직 계정으로 다시 로그인해 주세요."],
    forbidden: ["클라이언트 조회 권한이 없습니다", "조직 관리자에게 조회 권한을 문의하세요."],
    "no-membership": ["배정된 조직이 없습니다", "조직 관리자에게 소속 배정을 문의하세요."],
    "not-found": ["클라이언트 목록을 찾을 수 없습니다", "목록을 다시 불러오세요."],
    unavailable: ["클라이언트 목록을 불러오지 못했습니다", "잠시 후 다시 시도해 주세요."],
  } as const;
  const [title, description] = errors[error.code];
  return (
    <div className="rm-list-message">
      <div role="alert"><strong>{title}</strong><p>{description}</p></div>
      {error.status !== 401 && error.status !== 403 && (
        <button type="button" data-testid="retry-list" onClick={onRetry}>다시 시도</button>
      )}
      {error.code === "invalid-query" && <button type="button" onClick={onReset}>조건 초기화</button>}
    </div>
  );
}

function Summary({ data, filters, onFiltersChange }: {
  readonly data: ClientPage;
  readonly filters: ClientFilters;
  readonly onFiltersChange: ManagementHomeProps["onFiltersChange"];
}) {
  return (
    <div className="rm-list-summary" role="group" aria-label="보고 상태별 필터">
      <button type="button" aria-pressed={filters.status === null}
        onClick={() => onFiltersChange(toggleReportFilter(filters, null))}>
        <span>전체 등록</span><strong>{numbers.format(registeredTotal(data.counts, null))}</strong>
      </button>
      {REPORT_STATES.map(status => (
        <button key={status} type="button" data-testid={`status-${status}`} aria-pressed={filters.status === status}
          onClick={() => onFiltersChange(toggleReportFilter(filters, status))}>
          <span><i className={`rm-list-dot rm-list-${status}`} />{REPORT_STATE_LABELS[status]}</span>
          <strong>{numbers.format(data.counts[status])}</strong>
        </button>
      ))}
    </div>
  );
}

function DeviceTable({ data, filters, selection, activeDeviceId, onOpenDevice, onRegisterRow, onFiltersChange,
  showGuidance, policyAvailable }: {
  readonly data: ClientPage;
  readonly showGuidance: boolean;
  readonly policyAvailable?: boolean;
} & Pick<ManagementHomeProps, "filters" | "selection" | "activeDeviceId" | "onOpenDevice" |
  "onRegisterRow" | "onFiltersChange">) {
  const selected = pageSelection(data.items, selection.ids);

  function sortHeader(by: ClientFilters["sort"]["by"], className?: string) {
    const current = filters.sort.by === by;
    return (
      <th scope="col" className={className}
        aria-sort={current ? (filters.sort.direction === "asc" ? "ascending" : "descending") : undefined}>
        <button className="rm-list-sort" type="button"
          onClick={() => onFiltersChange({ ...filters, sort: nextSort(filters.sort, by) })}>
          {sortLabels[by]}
          <svg viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true">
            {(!current || filters.sort.direction === "asc") && <path d="m3 5 3-3 3 3" />}
            {(!current || filters.sort.direction === "desc") && <path d="m3 7 3 3 3-3" />}
          </svg>
        </button>
      </th>
    );
  }

  return (
    <table className="rm-list-table" aria-label="등록 클라이언트">
      <thead>
        <tr>
          <th scope="col" className="rm-list-check">
            <input type="checkbox" aria-label="현재 페이지 전체 선택" checked={selected.all}
              ref={element => { if (element) element.indeterminate = selected.mixed; }}
              onChange={selection.onTogglePage} />
          </th>
          <th scope="col" className="rm-list-status">보고 상태</th>
          {sortHeader("name")}
          <th scope="col" className="rm-list-wide rm-list-owner">소속·담당자</th>
          <th scope="col" className="rm-list-wide rm-list-os">OS</th>
          {sortHeader("version", "rm-list-wide rm-list-version")}
          {sortHeader("lastReportAt", "rm-list-time")}
        </tr>
      </thead>
      <tbody>
        {data.items.map(row => (
          <tr key={row.id} data-testid="device-row" className={activeDeviceId === row.id ? "rm-list-active" : undefined}>
            <td className="rm-list-check">
              <input type="checkbox" aria-label={`${row.name} (${row.id}) 선택`}
                checked={selection.ids.includes(row.id)} onChange={() => selection.onToggle(row.id)} />
            </td>
            <td className="rm-list-status">
              <RowStatus row={row} collection={data.collection} />
            </td>
            <td>
              <div className="rm-list-device">
                <span className="rm-list-device-icon"><Icon name="device" /></span>
                <div className="rm-list-device-text">
                  <button className="rm-list-open" type="button" data-testid="open-device"
                    aria-label={`${row.name} (${row.id}) 상세 열기`}
                    aria-current={activeDeviceId === row.id ? "true" : undefined}
                    ref={element => onRegisterRow(row.id, element)} onClick={() => onOpenDevice(row.id)}>
                    {row.name}
                  </button>
                  {row.alias && <span className="rm-list-secondary">{row.alias}</span>}
                  <span className="rm-list-secondary">{row.id}</span>
                  {row.versionTarget && (
                    <span className="rm-list-secondary" data-testid="version-target">
                      {VERSION_STATE_LABELS[row.versionTarget.state]} · 마지막 보고 기준
                    </span>
                  )}
                  {data.featureFilters && (
                    <FeatureReport row={row} feature={filters.feature} outage={outageForSite(data.collection, row.site)} />
                  )}
                  {policyAvailable && filters.desktopChange && data.desktopChange === filters.desktopChange &&
                    row.desktopChange === filters.desktopChange && (
                      <span className="rm-list-secondary" data-testid="device-desktop-change">
                        {DESKTOP_CHANGE_LABELS[filters.desktopChange]}
                      </span>
                    )}
                  {policyAvailable && filters.preflightChange && data.preflightChange === filters.preflightChange &&
                    row.preflightChange === filters.preflightChange && (
                      <span className="rm-list-secondary" data-testid="device-preflight-change">
                        {PREFLIGHT_CHANGE_LABELS[filters.preflightChange]}
                      </span>
                    )}
                  {policyAvailable && filters.certificateState && data.certificateState === filters.certificateState &&
                    row.certificateState === filters.certificateState && (
                      <span className="rm-list-secondary" data-testid="device-certificate-state">
                        {CERTIFICATE_STATE_LABELS[filters.certificateState]}
                      </span>
                    )}
                  {showGuidance && (
                    <DeviceNextStep row={row} outage={outageForSite(data.collection, row.site)}
                      selectedFeature={data.featureFilters === true ? filters.feature : null}
                      selectedPolicy={policyAvailable ? filters.policyReport : null} />
                  )}
                  <span className="rm-list-secondary rm-list-compact-version">보고 버전 · {row.version}</span>
                  {row.versionSource && (
                    <span className="rm-list-secondary rm-list-version-source" data-testid="version-source-row">
                      {VERSION_SOURCE_LABELS[row.versionSource]}
                    </span>
                  )}
                  <span className="rm-list-secondary rm-device-tags" data-testid="device-tags">태그 · {formatDeviceTags(row.tags)}</span>
                </div>
              </div>
            </td>
            <td className="rm-list-wide rm-list-owner">
              {row.site.label}{row.group && ` / ${row.group.label}`}
              <span className="rm-list-secondary">{row.owner ?? "담당자 미배정"}</span>
            </td>
            <td className="rm-list-wide rm-list-os">{OS_LABELS[row.os]}</td>
            <td className="rm-list-wide rm-list-version">{row.version}</td>
            <td className="rm-list-time"><ReportTime value={row.lastReportAt} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function SelectionActions({ selection, resultTotal, totalSelected }: {
  readonly selection: ManagementHomeProps["selection"];
  readonly resultTotal: number;
  readonly totalSelected: number;
}) {
  const canClear = totalSelected > 0 && !!selection.onClear;
  const collecting = !!selection.onSelectAll && selection.collecting;
  if (!selection.onSelectAll && !canClear) return null;
  return (
    <div className="rm-list-selection" role="group" aria-label="검색 결과 선택">
      {selection.onSelectAll && resultTotal > 0 && resultTotal <= maxSelection && (
        <button type="button" data-testid="select-results" disabled={selection.collecting}
          onClick={selection.onSelectAll}>검색 결과 전체 선택</button>
      )}
      {collecting && selection.onCancel && (
        <button type="button" data-testid="cancel-selection" onClick={selection.onCancel}>전체 선택 취소</button>
      )}
      {canClear && (
        <button type="button" data-testid="clear-selection" disabled={collecting}
          onClick={selection.onClear}>전체 선택 해제</button>
      )}
      {selection.onSelectAll && resultTotal > maxSelection && (
        <span>검색 결과가 2,000대를 초과합니다. 검색 범위를 좁혀 주세요.</span>
      )}
    </div>
  );
}

type HomeProps = ManagementHomeProps & {
  readonly policyAvailable?: boolean;
  readonly assignmentGapAvailable?: boolean;
};

export function ManagementHome(props: HomeProps) {
  const { page } = props;
  if (page.kind === "error" && (page.error.status === 401 || page.error.status === 403)) {
    return (
      <section className="rm-list" aria-label="클라이언트 목록">
        <header className="rm-list-heading">
          <h1 tabIndex={-1} ref={props.onRegisterHeading}>클라이언트</h1>
        </header>
        <div className="rm-list-panel">
          <ListError error={page.error} onRetry={props.onRetry} onReset={props.onResetFilters} />
        </div>
      </section>
    );
  }
  return <ClientList {...props} />;
}

export function VersionStateFilter({ filters, page, onFiltersChange, previouslyAvailable }:
  Pick<ManagementHomeProps, "filters" | "page" | "onFiltersChange"> & { readonly previouslyAvailable: boolean }) {
  const versionCounts = page.kind === "ready" ? page.data.versionCounts : undefined;
  if (page.kind === "ready" ? !versionCounts : !previouslyAvailable) return null;
  return (
    <select aria-label="버전 목표 상태" data-testid="version-state-filter" value={filters.versionState ?? ""}
      onChange={event => {
        const versionState = VERSION_STATES.find(state => state === event.currentTarget.value) ?? null;
        onFiltersChange({ ...filters, versionState });
      }}>
      <option value="">전체 버전 상태</option>
      {VERSION_STATES.map(state => (
        <option key={state} value={state}>
          {VERSION_STATE_LABELS[state]}{versionCounts && ` (${numbers.format(versionCounts[state])})`}
        </option>
      ))}
    </select>
  );
}

function ClientList(props: HomeProps) {
  const { filters, scope, page, pagination, selection, onFiltersChange, onResetFilters } = props;
  const [draft, setDraft] = useState(filters.q);
  const searchInput = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const lastSearch = useRef(filters.q);

  useEffect(() => {
    lastSearch.current = filters.q;
    if (!composing.current) setDraft(filters.q);
  }, [filters.q]);

  function updateSearch(value: string, inComposition = false) {
    setDraft(value);
    const query = pendingSearch(value, composing.current || inComposition, lastSearch.current);
    if (query !== null) {
      lastSearch.current = query;
      onFiltersChange({ ...filters, q: query });
    }
  }

  function resetFilters() {
    setDraft("");
    onResetFilters();
  }

  function removeActiveFilter(key: ActiveFilterKey) {
    if (composing.current) return false;
    const next = removeFilter({ ...filters, q: lastSearch.current }, key);
    if (key === "q") {
      lastSearch.current = next.q;
      setDraft(next.q);
    }
    onFiltersChange(next);
  }

  const data = page.kind === "ready" ? page.data : null;
  const allowedSiteIds = new Set(scope.sites.map(site => site.id));
  const diagnostics = page.kind === "ready" && !page.refreshing
    ? page.data.siteDiagnostics?.filter(entry => allowedSiteIds.has(entry.site.id))
    : undefined;
  const [hadVersionFilter, setHadVersionFilter] = useState(Boolean(data?.versionCounts));
  const [hadReportModeFilter, setHadReportModeFilter] = useState(data?.reportModeCounts !== undefined);
  useLayoutEffect(() => {
    if (data) setHadVersionFilter(Boolean(data.versionCounts));
    if (page.kind !== "loading") setHadReportModeFilter(data?.reportModeCounts !== undefined);
  }, [data, page.kind]);
  const showReportModeFilter = page.kind === "loading" ? hadReportModeFilter : data?.reportModeCounts !== undefined;
  const groups = scope.groups.filter(group => filters.site === null || group.siteId === filters.site);
  const selectedGroup = groups.find(group => group.id === filters.group);
  const assignmentGap = props.assignmentGapAvailable ? filters.assignmentGap : null;
  const groupConflict = filters.group !== null && assignmentGap === "group";
  const filtering = Boolean(filters.q || filters.site || filters.group || filters.os || filters.status ||
    filters.reportMode || filters.versionState || filters.versionSource || filters.feature || filters.featureStatus ||
    (props.policyAvailable && (filters.policyReport || filters.desktopChange || filters.preflightChange ||
      filters.certificateState)) ||
    assignmentGap);
  const resetInMessage = data?.items.length === 0 || (page.kind === "error" && page.error.code === "invalid-query");
  const selectedCount = data ? pageSelection(data.items, selection.ids).count : 0;
  const totalSelected = selection.totalSelected ?? selectedCount;

  return (
    <section className="rm-list" aria-label="클라이언트 목록">
      <header className="rm-list-heading">
        <h1 tabIndex={-1} ref={props.onRegisterHeading}>클라이언트</h1>
        {data && <div className="rm-list-counts">
          <span>등록 <strong>{numbers.format(registeredTotal(data.counts, null))}</strong>대</span>
          <span>설치 예정 <strong>{numbers.format(data.planned)}</strong>대</span>
        </div>}
      </header>

      {props.assignmentReceipt}
      <div className="rm-list-panel">
        {data && <Summary data={data} filters={filters} onFiltersChange={onFiltersChange} />}
        <div className="rm-list-filters" role="group" aria-label="클라이언트 검색 조건">
          <label className="rm-list-search">
            <Icon name="search" />
            <input ref={searchInput} type="search" data-testid="search" aria-label="이름, 별칭, 그룹, 담당자, 버전, 태그 검색"
              placeholder="이름, 별칭, 그룹, 담당자, 버전, 태그 검색" value={draft}
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={event => {
                composing.current = false;
                updateSearch(event.currentTarget.value);
              }}
              onChange={event => updateSearch(event.currentTarget.value,
                "isComposing" in event.nativeEvent && event.nativeEvent.isComposing === true)} />
          </label>
          <select aria-label="사업장" value={filters.site ?? ""}
            onChange={event => onFiltersChange(changeSite(filters, event.currentTarget.value || null, scope))}>
            <option value="">모든 사업장</option>
            {scope.sites.map(site => <option key={site.id} value={site.id}>{site.label}</option>)}
          </select>
          <select aria-label="그룹" value={filters.group ?? ""}
            onChange={event => onFiltersChange({ ...filters, group: event.currentTarget.value || null })}>
            <option value="">모든 그룹</option>
            {groups.map(group => <option key={group.id} value={group.id}>{group.label}{filters.site === null && groups.some(other => other.id !== group.id && other.label === group.label)
              ? ` · ${scope.sites.find(site => site.id === group.siteId)?.label ?? group.siteId}` : ""}</option>)}
          </select>
          <select aria-label="OS" value={filters.os ?? ""} onChange={event => {
            const os = scope.os.find(option => option.id === event.currentTarget.value);
            onFiltersChange({ ...filters, os: os?.id ?? null });
          }}>
            <option value="">모든 OS</option>
            {scope.os.map(os => <option key={os.id} value={os.id}>{os.id === "unknown" ? OS_LABELS.unknown : os.label}</option>)}
          </select>
          <VersionStateFilter filters={filters} page={page} onFiltersChange={onFiltersChange}
            previouslyAvailable={hadVersionFilter} />
          {data?.versionSourceCounts && (
            <VersionSourceFilter value={filters.versionSource} counts={data.versionSourceCounts}
              onChange={versionSource => onFiltersChange({ ...filters, versionSource })} />
          )}
          {showReportModeFilter && <ReportModeFilter value={filters.reportMode} counts={data?.reportModeCounts}
            onChange={reportMode => onFiltersChange({ ...filters, reportMode })} />}
          <FeatureFilter filters={filters} page={page} onFiltersChange={onFiltersChange} />
          {props.policyAvailable && <PolicyReportFilter value={filters.policyReport}
            onChange={policyReport => onFiltersChange({ ...filters, policyReport })} />}
          {props.assignmentGapAvailable && <AssignmentGapFilter value={assignmentGap}
            onChange={assignmentGap => onFiltersChange({ ...filters, assignmentGap })} />}
          {props.policyAvailable && <DesktopChangeFilter value={filters.desktopChange}
            onChange={desktopChange => onFiltersChange({ ...filters, desktopChange })} />}
          {props.policyAvailable && <PreflightChangeFilter value={filters.preflightChange}
            onChange={preflightChange => onFiltersChange({ ...filters, preflightChange })} />}
          {props.policyAvailable && <CertificateStateFilter value={filters.certificateState}
            onChange={certificateState => onFiltersChange({ ...filters, certificateState })} />}
          {filtering && !resetInMessage && <button type="button" onClick={resetFilters}>조건 초기화</button>}
        </div>
        <ActiveFilterSummary items={activeFilters(filters, scope, props.policyAvailable === true,
          props.assignmentGapAvailable === true)} onRemove={removeActiveFilter}
          loading={page.kind === "loading"} searchInput={searchInput} />

        {props.policyAvailable && selectedGroup && filters.policyReport &&
          page.kind === "ready" && !page.refreshing &&
          page.data.policyReport === filters.policyReport && page.data.versionCounts && (
            <GroupVersionReview groupLabel={selectedGroup.label} policyReport={filters.policyReport}
              counts={page.data.versionCounts} filters={filters} onFiltersChange={onFiltersChange} />
          )}

        {page.kind === "loading" && <div className="rm-list-message" role="status">클라이언트 목록을 불러오는 중입니다.</div>}
        {page.kind === "error" && <ListError error={page.error} onRetry={props.onRetry} onReset={resetFilters} />}
        {page.kind === "error" && totalSelected > 0 && selection.onClear && (
          <SelectionActions selection={selection} resultTotal={0} totalSelected={totalSelected} />
        )}
        {(selection.message || (selection.onSelectAll && selection.collecting)) && (
          <div className="rm-list-selection-status" role="status">
            {selection.onSelectAll && selection.collecting && <span>검색 결과를 선택하는 중입니다.</span>}
            {selection.message && <span>{selection.message}</span>}
          </div>
        )}
        {data && <>
          {data.collection.length > 0 && (
            <div className="rm-list-outage" role="status">
              <Icon name="warning" />
              <div>
                <strong>일부 사업장의 보고 수집이 지연되고 있습니다</strong>
                <ul>
                  {data.collection.map(outage => (
                    <li key={outage.site.id}>{outage.site.label} · 마지막 확인 <ReportTime value={outage.lastConfirmedAt} /></li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          {diagnostics && diagnostics.length > 0 && (
            <SiteDiagnostics key={JSON.stringify([filters, data.scopeRevision, props.pagination.number])}
              entries={diagnostics} review={props.siteReview} excludesSuspended={data.reportModeCounts !== undefined} />
          )}
          <div className="rm-list-result" role="status">
            <span>조회 결과 <strong>{numbers.format(data.total)}</strong>대</span>
            {selection.totalSelected !== undefined && (
              <span data-testid="selection-total">전체 {numbers.format(totalSelected)}대 선택</span>
            )}
            {(selection.totalSelected !== undefined || selectedCount > 0) && (
              <span>현재 페이지에서 {numbers.format(selectedCount)}대 선택</span>
            )}
            {page.kind === "ready" && page.refreshing && <span>갱신 중</span>}
          </div>
          {page.kind === "ready" && !page.refreshing && (
            <ReceiptCounts data={data} filters={filters} onFiltersChange={next => {
              if (!composing.current) onFiltersChange({ ...next, q: lastSearch.current });
            }} />
          )}
          <SelectionActions selection={selection} resultTotal={data.total} totalSelected={totalSelected} />
          {props.assignmentEditor}
          {data.items.length > 0 ? <DeviceTable {...props} data={data} showGuidance={page.kind === "ready" && !page.refreshing} /> : (
            <div className="rm-list-message">
              <strong>{filtering ? "조건에 맞는 클라이언트가 없습니다" : "등록된 클라이언트가 없습니다"}</strong>
              <p>{groupConflict ? "그룹을 지정하면 그룹 미배정 기기는 조회되지 않습니다."
                : filtering ? "검색어나 필터를 바꿔 다시 확인하세요."
                : "조직 관리자에게 클라이언트 등록 절차를 문의하세요."}</p>
              {filtering && <button type="button" onClick={resetFilters}>조건 초기화</button>}
            </div>
          )}
          <footer className="rm-list-footer">
            <span>보고 시각 · 한국 표준시</span>
            <nav aria-label="클라이언트 목록 페이지">
              <button type="button" data-testid="previous" aria-label="이전 페이지" disabled={!pagination.hasPrevious}
                onClick={pagination.onPrevious}><Icon name="previous" /></button>
              <span aria-current="page">{numbers.format(pagination.number)} 페이지</span>
              <button type="button" data-testid="next" aria-label="다음 페이지" disabled={data.nextCursor === null}
                onClick={pagination.onNext}><Icon name="next" /></button>
            </nav>
          </footer>
        </>}
      </div>
    </section>
  );
}
