import { useId, useLayoutEffect, useRef, useState } from "react";
import type {
  GroupHealth as Summary, GroupHealthQuery, Inventory, InventoryError, InventoryResult,
  ManagementSession, Option, OrganizationViewProps, ScopeRevision,
} from "./contracts.ts";
import { GroupBreakdown, REPORTS } from "./GroupBreakdown.tsx";
import { GroupChanges } from "./GroupChanges.tsx";
import { GroupRecoveries } from "./GroupRecoveries.tsx";
import { GroupPreflight } from "./GroupPreflight.tsx";
import { GroupFeatures } from "./GroupFeatures.tsx";
import { GroupPolicySummary } from "./GroupPolicySummary.tsx";
import "./groupHealth.css";

const VERSIONS = [
  ["below", "목표 미달"], ["met", "목표 충족"], ["unknown", "버전 확인 불가"], ["unconfigured", "목표 미설정"],
] as const;
const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const formatCount = new Intl.NumberFormat("ko-KR");

type HealthInventory = Pick<Inventory, "getGroupHealth" | "getGroupChanges" | "getGroupRecoveries" | "getGroupPreflight">;
type AccessHandler = (error: InventoryError) => void;
type HealthResult = InventoryResult<Summary>;
type ReadMode = "default" | "compare" | "policy";
type State = { kind: "idle" | "loading" } | { kind: "settled"; result: HealthResult };
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export function invalidateGroupHealth(current: State, origin: State, error: Extract<InventoryError, { status: 404 }>): State {
  return current === origin ? { kind: "settled", result: { ok: false, error } } : current;
}

export async function readGroupHealth(
  inventory: HealthInventory,
  query: GroupHealthQuery,
  request: { scopeRevision: ScopeRevision; signal: AbortSignal },
  onAccessError: AccessHandler,
  publish: (result: HealthResult) => void,
) {
  let result: HealthResult;
  try {
    result = await inventory.getGroupHealth?.(query, request) ?? unavailable;
  } catch {
    result = unavailable;
  }
  if (result.ok) {
    if (result.data.scopeRevision !== request.scopeRevision) {
      result = { ok: false, error: { status: 403, code: "forbidden" } };
    } else if (result.data.siteId !== query.siteId || result.data.groupId !== query.groupId
      || (result.data.breakdown !== undefined) !== (query.includeBreakdown === true)
      || (result.data.policyCounts !== undefined) !== (query.includePolicy === true)
      || result.data.breakdown?.some(row => (row.policyCounts !== undefined) !== (query.includePolicy === true))) {
      result = unavailable;
    }
  }
  // Session ownership is checked by the shell even after the selection is canceled.
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  if (!request.signal.aborted) publish(result);
}

export function GroupHealthResults({ summary, onBrowseClients, canBrowsePolicy }: {
  summary: Summary;
  onBrowseClients?: OrganizationViewProps["onBrowseClients"];
  canBrowsePolicy?: boolean;
}) {
  const browsePolicy = canBrowsePolicy === true && onBrowseClients;
  return (
    <div className="group-health-result" data-testid="group-health-result">
      <p>집계 기준 <time dateTime={summary.asOf}>{formatTime.format(new Date(summary.asOf))} KST</time></p>
      <dl className="group-health-counts">
        <div><dt>활성 등록 기기</dt><dd>{formatCount.format(summary.total)}</dd></div>
        <div><dt>미분류</dt><dd>{formatCount.format(summary.unassigned)}</dd></div>
      </dl>
      <div className="group-health-metrics">
        <div>
          <h3>보고 상태</h3>
          <dl className="group-health-counts">
            {REPORTS.map(([key, label]) => (
              <div key={key}><dt>{label}</dt><dd>{formatCount.format(summary.reports[key])}</dd></div>
            ))}
          </dl>
        </div>
        <div>
          <h3>정상 보고 기기의 버전 목표</h3>
          <dl className="group-health-counts">
            {VERSIONS.map(([key, label]) => (
              <div key={key}><dt>{label}</dt><dd>{formatCount.format(summary.versions[key])}</dd></div>
            ))}
          </dl>
        </div>
      </div>
      {summary.policyCounts && <>
        <p>최신 정상 보고에서 터미널·클립보드의 로컬 선택과 유효 정책을 대조한 기기 수입니다.
          차이는 규정 위반이나 배포 성공을 뜻하지 않습니다. 미확인은 정상 보고가 없거나 정책을 대조할 근거가 없는 기기입니다.</p>
        {browsePolicy && <p>기기 목록을 열면 현재 보고를 기준으로 다시 대조하므로 집계와 목록의 기기 수가 다를 수 있습니다.</p>}
        <GroupPolicySummary counts={summary.policyCounts}
          onBrowse={browsePolicy ? policyReport => browsePolicy(summary.siteId, summary.groupId, { policyReport }) : undefined} />
      </>}
      {summary.featureCounts && summary.reportStates &&
        <GroupFeatures featureCounts={summary.featureCounts} reportStates={summary.reportStates}
          onBrowse={onBrowseClients && (filter => onBrowseClients(summary.siteId, summary.groupId, filter))} />}
      {onBrowseClients && <>
        <button type="button" className="org-button" data-testid="group-health-browse"
          onClick={() => onBrowseClients(summary.siteId, summary.groupId)}>이 범위 기기 보기</button>
        <p>기기 목록의 상태별 집계는 조회 시점과 집계 기준에 따라 다를 수 있습니다.</p>
      </>}
    </div>
  );
}

function ScopeOptions({ options }: { options: readonly Option[] }) {
  const counts = new Map<string, number>();
  for (const option of options) {
    const label = option.label.trim() || option.id;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return options.map(option => {
    const label = option.label.trim() || option.id;
    return <option key={option.id} value={option.id}>
      {counts.get(label) === 1 ? label : `${label} (${option.id})`}
    </option>;
  });
}

function matchesSiteGroups(groups: readonly Option[], breakdown: NonNullable<Summary["breakdown"]>) {
  const remaining = new Set(groups.map(group => group.id));
  if (remaining.size !== groups.length) return false;
  for (const { groupId } of breakdown) {
    if (groupId !== null && !remaining.delete(groupId)) return false;
  }
  return remaining.size === 0;
}

export function GroupHealth({
  inventory, session, onAccessError, onBrowseClients, canCompareGroups, canBrowseUnassigned, canBrowsePolicy,
}: {
  inventory: HealthInventory;
  session: ManagementSession;
  onAccessError: AccessHandler;
  onBrowseClients?: OrganizationViewProps["onBrowseClients"];
  canCompareGroups?: boolean;
  canBrowseUnassigned?: boolean;
  canBrowsePolicy?: boolean;
}) {
  const heading = useId();
  const [siteId, setSiteId] = useState("");
  const [groupId, setGroupId] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const active = useRef<{ controller: AbortController; mode: ReadMode } | null>(null);
  const canRead = session.principal.role === "admin" && session.permissions.organization && !!inventory.getGroupHealth;
  const groups = session.scope.groups.filter(group => group.siteId === siteId);
  const hasSite = session.scope.sites.some(site => site.id === siteId);
  const hasPolicyScope = hasSite && (!groupId || groups.some(group => group.id === groupId));
  useLayoutEffect(() => {
    active.current = null;
    setState({ kind: "idle" });
    return () => active.current?.controller.abort();
  }, [inventory, session.scopeRevision, session.principal.id, canRead]);

  useLayoutEffect(() => {
    const request = active.current;
    if (request && request.mode !== "default" &&
      (canCompareGroups !== true || (request.mode === "policy" && !hasPolicyScope))) {
      request.controller.abort();
      active.current = null;
      setState({ kind: "idle" });
    }
  }, [canCompareGroups, hasPolicyScope]);

  if (!canRead) return null;
  const result = state.kind === "settled" ? state.result : null;
  const breakdown = result?.ok ? result.data.breakdown : undefined;
  const comparisonScopeMismatch = breakdown !== undefined && (
    !hasSite
    || !matchesSiteGroups(groups, breakdown)
  );
  const onScopeMissing = (error: Extract<InventoryError, { status: 404 }>) =>
    setState(current => invalidateGroupHealth(current, state, error));

  function clearResult() {
    active.current?.controller.abort();
    active.current = null;
    setState({ kind: "idle" });
  }

  function read(mode: ReadMode) {
    if (!siteId || (mode !== "default" && canCompareGroups !== true)) return;
    if (mode === "compare" && groupId) return;
    if (mode === "policy" && !hasPolicyScope) return;
    const includeBreakdown = mode === "compare" || (mode === "policy" && !groupId);
    active.current?.controller.abort();
    const controller = new AbortController();
    active.current = { controller, mode };
    setState({ kind: "loading" });
    void readGroupHealth(inventory, {
      siteId, groupId: groupId || null,
      ...(includeBreakdown ? { includeBreakdown: true } : {}),
      ...(mode === "policy" ? { includePolicy: true } : {}),
    }, {
      scopeRevision: session.scopeRevision, signal: controller.signal,
    }, onAccessError, result => setState({ kind: "settled", result }));
  }

  return (
    <section className="org-card group-health" aria-labelledby={heading}>
      <header className="org-card__head">
        <h2 id={heading} className="org-card__title">사업장·그룹 상태</h2>
      </header>
      <div className="group-health-controls">
        <label>사업장
          <select data-testid="group-health-site" value={siteId} onChange={event => {
            clearResult();
            setSiteId(event.currentTarget.value);
            setGroupId("");
          }}>
            <option value="">사업장 선택</option>
            <ScopeOptions options={session.scope.sites} />
          </select>
        </label>
        <label>그룹
          <select data-testid="group-health-group" disabled={!siteId} value={groupId} onChange={event => {
            clearResult();
            setGroupId(event.currentTarget.value);
          }}>
            <option value="">전체</option>
            <ScopeOptions options={groups} />
          </select>
        </label>
        <button type="button" className="org-button" data-testid="group-health-read"
          disabled={!siteId} onClick={() => read("default")}>{state.kind === "idle" ? "조회" : "다시 조회"}</button>
        {canCompareGroups === true && !groupId && <button type="button" className="org-button"
          data-testid="group-health-compare" disabled={!siteId} onClick={() => read("compare")}>그룹 비교</button>}
        {canCompareGroups === true && <button type="button" className="org-button"
          data-testid="group-health-policy" disabled={!hasPolicyScope} onClick={() => read("policy")}>정책 대조</button>}
      </div>
      {state.kind === "loading" && <p role="status">사업장·그룹 상태를 불러오는 중입니다.</p>}
      {result && !result.ok && <p role="alert">{result.error.status === 404
        ? "선택한 사업장 또는 그룹을 조회할 수 없습니다. 조직 정보를 새로고침한 뒤 다시 선택하세요."
        : "사업장·그룹 상태를 불러올 수 없습니다."}</p>}
      {canCompareGroups === true && comparisonScopeMismatch &&
        <p role="alert">그룹 정보가 변경되었습니다. 조직 정보를 새로고침한 뒤 다시 비교하세요.</p>}
      {result?.ok && (breakdown === undefined || (canCompareGroups === true && !comparisonScopeMismatch)) &&
        (!result.data.policyCounts || (canCompareGroups === true && hasPolicyScope)) && <>
        <GroupHealthResults summary={result.data} onBrowseClients={onBrowseClients} canBrowsePolicy={canBrowsePolicy} />
        {breakdown !== undefined && <GroupBreakdown rows={breakdown} groups={groups}
          onBrowse={onBrowseClients && ((groupId, filter) => onBrowseClients(siteId, groupId, filter))}
          canBrowsePolicy={canBrowsePolicy}
          canBrowseUnassigned={canBrowseUnassigned === true && canCompareGroups === true} />}
        {inventory.getGroupChanges && <GroupChanges inventory={inventory}
          scope={{ siteId: result.data.siteId, groupId: result.data.groupId }}
          scopeRevision={session.scopeRevision} onAccessError={onAccessError}
          onScopeMissing={onScopeMissing} />}
        {inventory.getGroupRecoveries && <GroupRecoveries inventory={inventory}
          scope={{ siteId: result.data.siteId, groupId: result.data.groupId }}
          scopeRevision={session.scopeRevision} onAccessError={onAccessError}
          onScopeMissing={onScopeMissing} onBrowseClients={onBrowseClients} />}
        {inventory.getGroupPreflight && <GroupPreflight inventory={inventory}
          scope={{ siteId: result.data.siteId, groupId: result.data.groupId }}
          scopeRevision={session.scopeRevision} onAccessError={onAccessError}
          onScopeMissing={onScopeMissing} />}
      </>}
    </section>
  );
}
