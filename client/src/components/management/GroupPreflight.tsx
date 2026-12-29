import { useId, useLayoutEffect, useRef, useState } from "react";
import type {
  BulkPreflightStatus, DeviceOs, GroupHealthQuery, GroupPreflightReason, GroupPreflightPage, GroupPreflightQuery, Inventory,
  InventoryError, InventoryResult, ScopeRevision,
} from "./contracts.ts";
import { OS_LABELS } from "./contracts.ts";
import { groupReadFailure } from "./groupReadFailure.ts";
import { PlatformChecks } from "./PlatformChecks.tsx";
import { checkReasons } from "./preflightTriage.ts";
import { useImeForm } from "./useImeForm.ts";
import "./groupPreflight.css";

const REASONS = {
  space: "설치 공간 부족",
  windows: "Windows 서비스·트레이·세션 확인",
  macos: "macOS 화면·입력 권한 확인",
  linux: "Linux 세션·캡처·입력 확인",
  unknown: "진단 미확인",
  evidence: "현재 점검 근거 없음",
  clear: "수집 항목 내 지적 없음",
} satisfies Record<GroupPreflightReason, string>;
const reasonKeys = Object.keys(REASONS) as GroupPreflightReason[];
const osOptions = Object.keys(OS_LABELS) as DeviceOs[];

type Gap = NonNullable<GroupPreflightQuery["gap"]>;
const GAPS = {
  suspended: "보고 정지",
  outage: "사업장 수집 장애",
  never: "최초 미보고",
  stale: "보고 지연 또는 미래 시각",
  missing: "최신 점검 누락",
} satisfies Record<Gap, string>;
const gapOptions = Object.keys(GAPS) as Gap[];

const EVIDENCE_GUIDANCE: Partial<Record<BulkPreflightStatus, string>> = {
  suspended: "보고가 정지되었습니다. 관리자에게 보고 재개 가능 여부를 확인하세요.",
  outage: "사업장 수집 장애 중입니다. 복구 뒤 최근 보고를 확인하세요.",
  never: "첫 보고 미수신. 현장에서 설치본 등록 상태와 첫 보고 여부를 확인하세요.",
  stale: "최근 보고가 지연되었거나 보고 시각이 미래입니다. 현장 네트워크와 시스템 시각을 확인하세요.",
  missing: "보고에 점검 항목이 없습니다. 현재 등록 세대의 보고 도구를 확인하세요.",
};

const LIMIT = 20;
const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric", month: "numeric", day: "numeric",
  hour: "2-digit", minute: "2-digit", second: "2-digit",
  fractionalSecondDigits: 3, hourCycle: "h23", timeZone: "Asia/Seoul",
});

type PreflightResult = InventoryResult<GroupPreflightPage>;
type State = { kind: "idle" | "loading" } | { kind: "settled"; result: PreflightResult };
type Props = {
  inventory: Pick<Inventory, "getGroupPreflight">;
  scope: GroupHealthQuery;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
  onScopeMissing: (error: Extract<InventoryError, { status: 404 }>) => void;
};
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

export async function readGroupPreflight(
  inventory: Props["inventory"],
  query: GroupPreflightQuery,
  request: { scopeRevision: ScopeRevision; signal: AbortSignal },
  onAccessError: Props["onAccessError"],
  publish: (result: PreflightResult) => void,
  onScopeMissing: Props["onScopeMissing"],
) {
  let result: PreflightResult;
  try {
    result = await inventory.getGroupPreflight?.(query, request) ?? unavailable;
  } catch {
    result = unavailable;
  }
  if (result.ok) {
    const { data } = result;
    if (data.scopeRevision !== request.scopeRevision) {
      result = { ok: false, error: { status: 403, code: "forbidden" } };
    } else if (data.siteId !== query.siteId || data.groupId !== query.groupId
      || data.reason !== query.reason || data.device !== query.device || data.os !== query.os
      || data.gap !== query.gap) {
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

export function GroupPreflightResults({ page, onFollow }: {
  page: GroupPreflightPage;
  onFollow: (device: string) => void;
}) {
  return (
    <div className="group-preflight-result">
      <p>조회 시각 <ReceiptTime value={page.asOf} /></p>
      <p>적용 운영체제 · {page.os === undefined ? "전체" : OS_LABELS[page.os]}</p>
      {page.gap !== undefined && <p data-testid="group-preflight-applied-gap">적용 근거 조건 · {GAPS[page.gap]}</p>}
      <p>범위 내 전체 {page.total}대 · 현재 {page.items.length}대 표시 · 최대 {LIMIT}대</p>
      <p>범위 내 전체 대수와 사유별 대수는 운영체제, 기기 ID, 근거 조건을 모두 적용하고 사유 필터를 적용하기 전 기준입니다. 기기 한 대가 여러 사유에 집계될 수 있습니다.</p>
      <dl>
        {reasonKeys.map(key => <div key={key}><dt>{REASONS[key]}</dt><dd>{page.counts[key]}대</dd></div>)}
      </dl>
      {page.items.length > 0 && (
        <p>설치본을 다시 조회하면 이 사업장과 그룹에서 해당 ID를 유지하고 운영체제, 사유, 근거 조건을 해제합니다. 이후 변경된 운영체제도 확인할 수 있습니다.</p>
      )}
      {page.items.length === 0 ? <p role="status">조건에 맞는 기기가 없습니다.</p> : (
        <ul className="group-preflight-rows">
          {page.items.map(item => {
            const { id, generation, os, status, preflight } = item;
            const reasons = checkReasons(item);
            return <li key={id} data-testid="group-preflight-row">
              <dl>
                <dt>설치본 ID</dt><dd>{id}</dd>
                <dt>등록 세대</dt><dd>{generation}</dd>
                <dt>운영체제</dt><dd>{OS_LABELS[os]}</dd>
                <dt>현장 확인 사유</dt><dd>{reasons.map(key => REASONS[key]).join(" · ") || REASONS.clear}</dd>
              </dl>
              {preflight ? (
                <details>
                  <summary>점검 상세</summary>
                  <PlatformChecks os={os} preflight={preflight} historical={false}
                    receivedAt={<ReceiptTime value={preflight.receivedAt} />} />
                </details>
              ) : <p>{EVIDENCE_GUIDANCE[status] ?? REASONS.evidence}</p>}
              <button type="button" className="org-button" data-testid="group-preflight-follow"
                aria-label={`${id} 설치본 다시 조회`} onClick={() => onFollow(id)}>이 설치본 다시 조회</button>
            </li>;
          })}
        </ul>
      )}
    </div>
  );
}

function GroupPreflightPanel({ inventory, scope, scopeRevision, onAccessError, onScopeMissing }: Props) {
  const imeForm = useImeForm();
  const [reason, setReason] = useState<GroupPreflightQuery["reason"]>(null);
  const [os, setOs] = useState<DeviceOs | "">("");
  const [gap, setGap] = useState<Gap | "">("");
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

  function read(nextReason: GroupPreflightQuery["reason"], nextDevice: string, nextOs: DeviceOs | "", nextGap: Gap | "") {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setState({ kind: "loading" });
    void readGroupPreflight(inventory, {
      ...scope, reason: nextReason, device: nextDevice || null, ...(nextOs && { os: nextOs }),
      ...(nextGap && { gap: nextGap }),
    },
      { scopeRevision, signal: controller.signal }, onAccessError,
      result => setState({ kind: "settled", result }), onScopeMissing);
  }

  function follow(id: string) {
    setReason(null);
    setOs("");
    setGap("");
    setDevice(id);
    read(null, id, "", "");
  }

  return (
    <>
      <p>현재 보고 근거로 설치 전 현장 확인 대상을 조회합니다. 설치 및 접속 가능 여부는 현장에서 별도로 확인하세요.</p>
      <p>운영체제 조건은 마지막 보고 기준입니다. 보고 정지, 수집 장애, 오래된 보고는 현재 상태나 설치 가능 여부를 확인할 근거가 되지 않습니다.</p>
      <form className="group-health-controls group-preflight-controls" {...imeForm} onSubmit={event => {
        event.preventDefault();
        read(reason, device, os, gap);
      }}>
        <label>보고된 운영체제
          <select data-testid="group-preflight-os" value={os} onChange={event => {
            clearResult();
            setOs(event.currentTarget.value as DeviceOs | "");
          }}>
            <option value="">전체</option>
            {osOptions.map(value => <option key={value} value={value}>{OS_LABELS[value]}</option>)}
          </select>
        </label>
        <label>점검 근거 조건
          <select data-testid="group-preflight-gap" value={gap} onChange={event => {
            clearResult();
            setGap(event.currentTarget.value as Gap | "");
          }}>
            <option value="">전체</option>
            {gapOptions.map(value => <option key={value} value={value}>{GAPS[value]}</option>)}
          </select>
        </label>
        <label>현장 확인 사유
          <select data-testid="group-preflight-reason" value={reason ?? ""} onChange={event => {
            clearResult();
            setReason((event.currentTarget.value || null) as GroupPreflightQuery["reason"]);
          }}>
            <option value="">전체</option>
            {reasonKeys.map(key => <option key={key} value={key}>{REASONS[key]}</option>)}
          </select>
        </label>
        <label>기기 ID (정확히 일치)
          <input type="text" pattern="[A-Za-z0-9_\-]{1,64}" maxLength={64} data-testid="group-preflight-device" value={device} onChange={event => {
            clearResult();
            setDevice(event.currentTarget.value);
          }} />
        </label>
        <button type="submit" className="org-button" data-testid="group-preflight-read">
          {state.kind === "idle" ? "조회" : "다시 조회"}
        </button>
      </form>
      {state.kind === "loading" && <p role="status">그룹 설치 전 점검을 불러오는 중입니다.</p>}
      {result && !result.ok && <p role="alert">그룹 설치 전 점검을 불러올 수 없습니다. {groupReadFailure(result.error)}</p>}
      {result?.ok && <GroupPreflightResults page={result.data} onFollow={follow} />}
    </>
  );
}

export function GroupPreflight(props: Props) {
  const panel = useId();
  const [open, setOpen] = useState(false);
  return (
    <div className="group-preflight">
      <button type="button" className="org-button" data-testid="group-preflight-toggle"
        aria-expanded={open} aria-controls={panel} onClick={() => setOpen(current => !current)}>
        {open ? "그룹 설치 전 점검 접기" : "그룹 설치 전 점검 열기"}
      </button>
      <div id={panel} hidden={!open}>
        {open && <GroupPreflightPanel {...props} />}
      </div>
    </div>
  );
}
