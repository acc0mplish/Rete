import { useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  AssetLookup as Lookup, AssetRecord, Inventory, InventoryError, InventoryResult, ManagementSession,
} from "./contracts.ts";
import { AssetBatchPanel } from "./AssetBatchPanel.tsx";
import { AssetException } from "./AssetException.tsx";
import { useImeForm } from "./useImeForm.ts";
import "./onboarding.css";
import "./assetLookup.css";

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
const EVENTS: Record<Extract<AssetRecord, { kind: "active" }>["event"], string> = {
  registered: "등록",
  baseline: "기준 등록 기록",
  moved: "사업장 이동",
  replaced: "설치본 교체",
  reactivated: "재등록",
};

interface AssetLookupProps {
  readonly inventory: Pick<Inventory, "getAssetLookup" | "getAssetBatch" | "enrollmentException">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

export function parseExpectedGeneration(input: string): number | null {
  if (!/^[1-9][0-9]*$/.test(input)) return null;
  const generation = Number(input);
  return Number.isSafeInteger(generation) ? generation : null;
}

export async function readAssetLookup(
  { inventory, session, onAccessError }: AssetLookupProps,
  id: string,
  signal: AbortSignal,
): Promise<InventoryResult<Lookup> | null> {
  let result: InventoryResult<Lookup> | undefined;
  try {
    result = await inventory.getAssetLookup?.(id, { scopeRevision: session.scopeRevision, signal });
  } catch {
    result = UNAVAILABLE;
  }

  // Authorization failures belong to the session even after the form cancels the read.
  if (result && !result.ok && (result.error.status === 401 || result.error.status === 403)) {
    onAccessError(result.error);
    return null;
  }
  if (signal.aborted) return null;
  if (!result) return UNAVAILABLE;
  if (!result.ok) return result;

  const { data } = result;
  if (data.scopeRevision !== session.scopeRevision) {
    onAccessError({ status: 403, code: "forbidden" });
    return null;
  }
  if (data.id !== id || (data.record && !session.scope.sites.some(site => site.id === data.record?.siteId))) {
    return UNAVAILABLE;
  }
  return result;
}

function Timestamp({ value }: { readonly value: string }) {
  return <time dateTime={value}>{value.replace("T", " ").replace("Z", " UTC")}</time>;
}

export function AssetLookupResult({ data, expected }: {
  readonly data: Lookup;
  readonly expected: number | null;
}) {
  const { record } = data;
  return (
    <div className="asset-lookup-result onboarding-row" data-testid="asset-lookup-result">
      <strong>{record?.kind === "planned" ? "설치 예정" : record?.kind === "active" ? "활성 등록"
        : record?.kind === "retired" ? "퇴역" : "확인 가능한 기록 없음"}</strong>
      <dl>
        <dt>설치본 ID</dt><dd><bdi className="org-mono">{data.id}</bdi></dd>
        <dt>조회 기준 시각</dt><dd><Timestamp value={data.asOf} /></dd>
        {record && <><dt>사업장 ID</dt><dd><bdi>{record.siteId}</bdi></dd></>}
        {record && record.kind !== "retired" && <><dt>표시 이름</dt><dd><bdi>{record.name}</bdi></dd></>}
        {record && record.kind !== "planned" && <><dt>등록 세대</dt><dd>{record.generation}</dd></>}
        {record?.kind === "active" && <>
          <dt>마지막 등록 사건</dt><dd>{EVENTS[record.event]} · <Timestamp value={record.recordedAt} /></dd>
          <dt>마지막 보고 수신</dt>
          <dd>{record.lastReportAt !== null ? <Timestamp value={record.lastReportAt} />
            : record.suspended ? "보고 수신 이력 없음" : "첫 보고 대기"}</dd>
        </>}
        {record?.kind === "retired" && <><dt>퇴역 시각</dt><dd><Timestamp value={record.retiredAt} /></dd></>}
        {expected !== null && <>
          <dt>기대 세대 대조 ({expected})</dt>
          <dd>{!record || record.kind === "planned" ? "비교 불가"
            : record.generation === expected ? "일치" : "불일치"}</dd>
        </>}
      </dl>
      {record?.kind === "planned" && <p>설치 예정 자산은 등록 대수에 포함되지 않습니다.</p>}
      {record?.kind === "retired" && <p>퇴역 기록이 보존되어 있습니다.</p>}
      {record?.kind === "active" && <>
        {record.suspended && <p className="org-notice org-notice--warn">보고 정지</p>}
        {record.collectionOutage && <p className="org-notice org-notice--warn">사업장 보고 수집 장애</p>}
        {record.lastReportAt !== null && Date.parse(record.lastReportAt) > Date.parse(data.asOf) &&
          <p className="org-notice org-notice--warn">보고 수신 시각이 조회 기준 시각보다 늦습니다.</p>}
      </>}
    </div>
  );
}

type LookupState =
  | { kind: "idle" | "loading" | "error" }
  | { kind: "ready"; data: Lookup; expected: number | null };

function AssetLookupForm(props: AssetLookupProps) {
  const imeForm = useImeForm();
  const [id, setId] = useState("");
  const [generation, setGeneration] = useState("");
  const [validation, setValidation] = useState("");
  const [state, setState] = useState<LookupState>({ kind: "idle" });
  const current = useRef<AbortController | null>(null);

  useLayoutEffect(() => () => current.current?.abort(), []);

  function clear() {
    current.current?.abort();
    current.current = null;
    setState({ kind: "idle" });
    setValidation("");
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clear();
    if (!DEVICE_ID.test(id)) {
      setValidation("설치본 ID를 영문, 숫자, 밑줄, 하이픈으로 1~64자 입력하세요.");
      return;
    }
    const expected = parseExpectedGeneration(generation);
    if (generation !== "" && expected === null) {
      setValidation("기대 등록 세대는 1 이상의 안전한 정수를 입력하세요. 앞에 0을 붙일 수 없습니다.");
      return;
    }
    const controller = new AbortController();
    current.current = controller;
    setState({ kind: "loading" });
    const result = await readAssetLookup(props, id, controller.signal);
    if (current.current !== controller || controller.signal.aborted) return;
    current.current = null;
    if (!result) setState({ kind: "idle" });
    else if (result.ok) setState({ kind: "ready", data: result.data, expected });
    else setState({ kind: "error" });
  }

  return (
    <div className="onboarding-list">
      <form className="onboarding-filters" {...imeForm} onSubmit={submit}>
        <label>설치본 ID
          <input data-testid="asset-lookup-id" value={id} autoComplete="off" autoCapitalize="none" spellCheck={false}
            onChange={event => { clear(); setId(event.target.value); }} />
        </label>
        <label>기대 등록 세대 (선택)
          <input data-testid="asset-lookup-generation" value={generation} inputMode="numeric" autoComplete="off"
            onChange={event => { clear(); setGeneration(event.target.value); }} />
        </label>
        <div><button type="submit" className="org-button" data-testid="asset-lookup-read">조회</button></div>
      </form>
      {validation && <p role="alert">{validation}</p>}
      {state.kind === "error" && <p role="alert">설치본 기록을 불러오지 못했습니다. 다시 조회해 주세요.</p>}
      <div role="status">
        {state.kind === "loading" && <p>설치본 기록을 조회하는 중입니다.</p>}
        {state.kind === "ready" && <AssetLookupResult data={state.data} expected={state.expected} />}
      </div>
      {state.kind === "ready" && (
        <AssetException inventory={props.inventory} session={props.session} id={state.data.id}
          record={state.data.record} onAccessError={props.onAccessError} />
      )}
    </div>
  );
}

export function AssetLookup(props: AssetLookupProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const { inventory, session } = props;
  if (!inventory.getAssetLookup || session.principal.role !== "admin" || !session.permissions.organization) return null;

  return (
    <section className="org-card onboarding-queue asset-lookup" aria-label="설치본 ID 조회">
      <button type="button" className="org-button" data-testid="asset-lookup-toggle" aria-expanded={open}
        aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        설치본 ID 조회
      </button>
      <div id={panelId} hidden={!open}>{open && <AssetLookupForm {...props} />}</div>
      {session.assetBatchSupported === true && inventory.getAssetBatch &&
        <AssetBatchPanel key={JSON.stringify([session.organization.id, session.principal.id, session.scopeRevision])}
          inventory={inventory} session={session} onAccessError={props.onAccessError} />}
    </section>
  );
}
