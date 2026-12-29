import { useId, useLayoutEffect, useRef, useState } from "react";
import type {
  GroupHealthQuery, GroupRecoveriesPage, GroupRecoveriesQuery, Inventory,
  InventoryError, InventoryResult, OrganizationViewProps, ScopeRevision,
} from "./contracts.ts";
import { groupReadFailure } from "./groupReadFailure.ts";
import { RecoveryNextSteps } from "./RecoveryNextSteps.tsx";
import { recoveryInterval } from "./recoveryInterval.ts";
import { useImeForm } from "./useImeForm.ts";
import "./groupRecoveries.css";

const PHASES = {
  observing: "첫 수신 · 다음 보고 대기",
  confirmed: "연속 2회 수신",
} satisfies Record<NonNullable<GroupRecoveriesQuery["phase"]>, string>;
const LIMIT = 20;
const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "numeric", day: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
  fractionalSecondDigits: 3, hourCycle: "h23", timeZone: "Asia/Seoul",
});

type RecoveriesResult = InventoryResult<GroupRecoveriesPage>;
type State = { kind: "idle" | "loading" } | { kind: "settled"; result: RecoveriesResult };
type Props = {
  inventory: Pick<Inventory, "getGroupRecoveries">;
  scope: GroupHealthQuery;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
  onScopeMissing: (error: Extract<InventoryError, { status: 404 }>) => void;
  onBrowseClients?: OrganizationViewProps["onBrowseClients"];
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export async function readGroupRecoveries(
  inventory: Props["inventory"],
  query: GroupRecoveriesQuery,
  request: { scopeRevision: ScopeRevision; signal: AbortSignal },
  onAccessError: Props["onAccessError"],
  publish: (result: RecoveriesResult) => void,
  onScopeMissing: Props["onScopeMissing"],
) {
  let result: RecoveriesResult;
  try {
    result = await inventory.getGroupRecoveries?.(query, request) ?? unavailable;
  } catch {
    result = unavailable;
  }
  if (result.ok) {
    const { data } = result;
    if (data.scopeRevision !== request.scopeRevision) {
      result = { ok: false, error: { status: 403, code: "forbidden" } };
    } else if (data.siteId !== query.siteId || data.groupId !== query.groupId
      || data.phase !== query.phase || data.device !== query.device
      || Object.hasOwn(data, "includeCollection")
      || Object.hasOwn(data, "collectionOutage") !== (query.includeCollection === true)
      || (query.includeCollection === true && data.collectionOutage === undefined)
      || Object.hasOwn(data, "impact") !== (query.includeImpact === true)
      || (query.includeImpact === true && (data.impact === undefined
        || (data.impact === null) !== (data.collectionOutage != null)))) {
      result = unavailable;
    }
  }
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  if (request.signal.aborted) return;
  if (!result.ok && result.error.status === 404) return onScopeMissing(result.error);
  publish(result);
}

function ReceiptTime({ value }: { value: string }) {
  return <time dateTime={value}>{timestampFormat.format(new Date(value))} KST</time>;
}

export function GroupRecoveriesResults({ page, onFollow, onBrowseClients, onPhase }: {
  page: GroupRecoveriesPage;
  onFollow: (device: string) => void;
  onBrowseClients?: Props["onBrowseClients"];
  onPhase?: (phase: GroupRecoveriesPage["phase"]) => void;
}) {
  const outage = page.collectionOutage;
  if (outage != null) {
    return (
      <div className="group-recoveries-result" data-testid="group-recovery-outage" role="status">
        <p>사업장 수집 장애 설정이 있어 지연 후 수신 판단을 보류합니다.</p>
        <dl>
          <dt>사업장 ID</dt><dd>{page.siteId}</dd>
          <dt>조회 기준</dt><dd><ReceiptTime value={page.asOf} /></dd>
          <dt>마지막 수집 확인 시각</dt><dd>{outage.lastConfirmedAt === null
            ? "미확인" : <ReceiptTime value={outage.lastConfirmedAt} />}</dd>
        </dl>
        <p>수집 상태를 확인한 후 다시 조회하세요.</p>
      </div>
    );
  }

  return (
    <div className="group-recoveries-result">
      {page.device == null && page.impact != null && <>
        <p>조회 시점 보고 현황 · 현재 등록 기기 전체 · 단계 필터와 무관</p>
        <dl data-testid="group-recovery-impact">
          <dt>전체</dt><dd>{page.impact.total}대</dd>
          <dt>정상</dt><dd>{page.impact.normal}대</dd>
          <dt>지연</dt><dd>{page.impact.delayed}대</dd>
          <dt>장기 미보고</dt><dd>{page.impact.longUnreported}대</dd>
          <dt>최초 미보고</dt><dd>{page.impact.never}대</dd>
          <dt>정지</dt><dd>{page.impact.suspended}대</dd>
          <dt>보류</dt><dd>{page.impact.pending}대</dd>
        </dl>
        <RecoveryNextSteps page={page} onBrowseClients={onBrowseClients} onPhase={onPhase} />
      </>}
      <p>첫 수신 조회 범위 <ReceiptTime value={page.from} /> 이후부터 <ReceiptTime value={page.asOf} />까지</p>
      <p>연속 2회 수신은 지연 원인 해소나 장애 종료를 증명하지 않습니다.</p>
      <dl>
        <dt>{PHASES.observing}</dt><dd>{page.counts.observing}대</dd>
        <dt>{PHASES.confirmed}</dt><dd>{page.counts.confirmed}대</dd>
      </dl>
      <p>현재 {page.items.length}대 표시 · 최대 {LIMIT}대</p>
      {page.items.length === 0 ? <p role="status">조건에 맞는 기기가 없습니다.</p> : (
        <ul className="group-recoveries-rows">
          {page.items.map(({ id, generation, lastReportAt, recovery }) => (
            <li key={id} data-testid="group-recovery-row">
              <dl>
                <dt>기기 ID</dt><dd>{id}</dd>
                <dt>단계</dt><dd>{PHASES[recovery.phase]}</dd>
                <dt>등록 세대</dt><dd>{generation}</dd>
                <dt>지연 전 마지막 수신</dt><dd><ReceiptTime value={recovery.previousAt} /></dd>
                <dt>첫 수신</dt><dd><ReceiptTime value={recovery.firstAt} /></dd>
                <dt>지연 전부터 첫 수신까지</dt>
                <dd data-testid="group-recovery-gap">{recoveryInterval(recovery.previousAt, recovery.firstAt)}</dd>
                {recovery.confirmedAt !== null && <>
                  <dt>두 번째 수신</dt><dd><ReceiptTime value={recovery.confirmedAt} /></dd>
                  {recovery.phase === "confirmed" && <>
                    <dt>첫 수신부터 두 번째까지</dt>
                    <dd data-testid="group-recovery-interval">{recoveryInterval(recovery.firstAt, recovery.confirmedAt)}</dd>
                  </>}
                </>}
                <dt>최근 수신</dt><dd><ReceiptTime value={lastReportAt} /></dd>
              </dl>
              <button type="button" className="org-button" data-testid="group-recovery-follow"
                aria-label={`${id} 기기 다시 조회`} onClick={() => onFollow(id)}>이 기기 다시 조회</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function GroupRecoveriesPanel({
  inventory, scope, scopeRevision, onAccessError, onScopeMissing, onBrowseClients,
}: Props) {
  const imeForm = useImeForm();
  const [phase, setPhase] = useState<GroupRecoveriesQuery["phase"]>(null);
  const [device, setDevice] = useState("");
  const [state, setState] = useState<State>({ kind: "idle" });
  const active = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => active.current?.abort(), []);
  const result = state.kind === "settled" ? state.result : null;

  function clearResult() {
    active.current?.abort();
    active.current = null;
    setState({ kind: "idle" });
  }

  function read(nextPhase: GroupRecoveriesQuery["phase"], nextDevice: string) {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    void readGroupRecoveries(inventory, {
      ...scope, phase: nextPhase, device: nextDevice || null, includeCollection: true,
      ...(!nextDevice && { includeImpact: true }),
    },
      { scopeRevision, signal: controller.signal }, onAccessError,
      result => setState({ kind: "settled", result }), onScopeMissing);
  }

  function follow(id: string) {
    setPhase(null);
    setDevice(id);
    read(null, id);
  }

  return (
    <>
      <p>최근 24시간 내 첫 수신을 기록한 정상 보고 기기의 현재 근거를 조회합니다. 시각은 서버 수신 기준입니다.</p>
      <form className="group-health-controls group-recoveries-controls" {...imeForm} onSubmit={event => {
        event.preventDefault();
        read(phase, device);
      }}>
        <label>단계
          <select data-testid="group-recovery-phase" value={phase ?? ""} onChange={event => {
            clearResult();
            setPhase((event.currentTarget.value || null) as GroupRecoveriesQuery["phase"]);
          }}>
            <option value="">전체</option>
            <option value="observing">{PHASES.observing}</option>
            <option value="confirmed">{PHASES.confirmed}</option>
          </select>
        </label>
        <label>기기 ID
          <input type="text" data-testid="group-recovery-device" value={device} onChange={event => {
            clearResult();
            setDevice(event.currentTarget.value);
          }} />
        </label>
        <button type="submit" className="org-button" data-testid="group-recovery-read">
          {state.kind === "idle" ? "조회" : "다시 조회"}
        </button>
      </form>
      {state.kind === "loading" && <p role="status">지연 후 수신 근거를 불러오는 중입니다.</p>}
      {result && !result.ok && <p role="alert">지연 후 수신 근거를 불러올 수 없습니다. {groupReadFailure(result.error)}</p>}
      {result?.ok && <GroupRecoveriesResults page={result.data} onFollow={follow}
        onBrowseClients={onBrowseClients} onPhase={nextPhase => {
          setPhase(nextPhase);
          setDevice("");
          read(nextPhase, "");
        }} />}
    </>
  );
}

export function GroupRecoveries(props: Props) {
  const panel = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="group-recoveries">
      <button type="button" className="org-button" data-testid="group-recovery-toggle"
        aria-expanded={open} aria-controls={panel} onClick={() => setOpen(current => !current)}>
        {open ? "지연 후 보고 수신 접기" : "지연 후 보고 수신 열기"}
      </button>
      <div id={panel} hidden={!open}>
        {open && <GroupRecoveriesPanel {...props} />}
      </div>
    </div>
  );
}
