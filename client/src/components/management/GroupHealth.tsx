import { useId, useLayoutEffect, useRef, useState } from "react";
import type {
  GroupHealth as Summary, GroupHealthQuery, Inventory, InventoryError, InventoryResult,
  ManagementSession, Option, OrganizationViewProps, ScopeRevision,
} from "./contracts.ts";
import { GroupChanges } from "./GroupChanges.tsx";
import { GroupRecoveries } from "./GroupRecoveries.tsx";
import { GroupPreflight } from "./GroupPreflight.tsx";
import { GroupFeatures } from "./GroupFeatures.tsx";
import "./groupHealth.css";

const REPORTS = [
  ["suspended", "보고 정지"], ["outage", "사업장 보고 장애"], ["pending", "보고 시각 확인 대기"],
  ["never", "첫 보고 없음"], ["delayed", "보고 지연"], ["longUnreported", "장기 미보고"], ["normal", "정상 보고"],
] as const;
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
    } else if (result.data.siteId !== query.siteId || result.data.groupId !== query.groupId) {
      result = unavailable;
    }
  }
  // Session ownership is checked by the shell even after the selection is canceled.
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  if (!request.signal.aborted) publish(result);
}

export function GroupHealthResults({ summary, onBrowseClients }: {
  summary: Summary;
  onBrowseClients?: OrganizationViewProps["onBrowseClients"];
}) {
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

export function GroupHealth({ inventory, session, onAccessError, onBrowseClients }: {
  inventory: HealthInventory;
  session: ManagementSession;
  onAccessError: AccessHandler;
  onBrowseClients?: OrganizationViewProps["onBrowseClients"];
}) {
  const heading = useId();
  const [siteId, setSiteId] = useState("");
  const [groupId, setGroupId] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);
  const canRead = session.principal.role === "admin" && session.permissions.organization && !!inventory.getGroupHealth;
  useLayoutEffect(() => {
    setState({ kind: "idle" });
    return () => active.current?.abort();
  }, [inventory, session.scopeRevision, session.principal.id, canRead]);

  if (!canRead) return null;
  const groups = session.scope.groups.filter(group => group.siteId === siteId);
  const result = state.kind === "settled" ? state.result : null;
  const onScopeMissing = (error: Extract<InventoryError, { status: 404 }>) =>
    setState(current => invalidateGroupHealth(current, state, error));

  function clearResult() {
    active.current?.abort();
    active.current = null;
    setState({ kind: "idle" });
  }

  function read() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    void readGroupHealth(inventory, { siteId, groupId: groupId || null }, {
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
          disabled={!siteId} onClick={read}>{state.kind === "idle" ? "조회" : "다시 조회"}</button>
      </div>
      {state.kind === "loading" && <p role="status">사업장·그룹 상태를 불러오는 중입니다.</p>}
      {result && !result.ok && <p role="alert">{result.error.status === 404
        ? "선택한 사업장 또는 그룹을 조회할 수 없습니다. 조직 정보를 새로고침한 뒤 다시 선택하세요."
        : "사업장·그룹 상태를 불러올 수 없습니다."}</p>}
      {result?.ok && <>
        <GroupHealthResults summary={result.data} onBrowseClients={onBrowseClients} />
        {inventory.getGroupChanges && <GroupChanges inventory={inventory}
          scope={{ siteId: result.data.siteId, groupId: result.data.groupId }}
          scopeRevision={session.scopeRevision} onAccessError={onAccessError}
          onScopeMissing={onScopeMissing} />}
        {inventory.getGroupRecoveries && <GroupRecoveries inventory={inventory}
          scope={{ siteId: result.data.siteId, groupId: result.data.groupId }}
          scopeRevision={session.scopeRevision} onAccessError={onAccessError}
          onScopeMissing={onScopeMissing} />}
        {inventory.getGroupPreflight && <GroupPreflight inventory={inventory}
          scope={{ siteId: result.data.siteId, groupId: result.data.groupId }}
          scopeRevision={session.scopeRevision} onAccessError={onAccessError}
          onScopeMissing={onScopeMissing} />}
      </>}
    </section>
  );
}
