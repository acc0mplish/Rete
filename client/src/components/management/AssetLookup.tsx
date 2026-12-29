import { useId, useLayoutEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import type {
  AssetLookup as Lookup, Inventory, InventoryError, InventoryResult, ManagementSession,
} from "./contracts.ts";
import { AssetBatchPanel } from "./AssetBatchPanel.tsx";
import { InstallationReview } from "./InstallationReview.tsx";
import { AssetException } from "./AssetException.tsx";
import { useImeForm } from "./useImeForm.ts";
import "./onboarding.css";
import "./assetLookup.css";

const DEVICE_ID = /^[A-Za-z0-9_-]{1,64}$/;
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;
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

export { InstallationReview as AssetLookupResult };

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
        {state.kind === "ready" && <InstallationReview data={state.data} expected={state.expected} />}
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

  const context = JSON.stringify([
    session.organization.id, session.principal.id, session.scopeRevision,
    session.scope.sites.map(site => site.id),
  ]);
  return (
    <section className="org-card onboarding-queue asset-lookup" aria-label="설치본 ID 조회">
      <button type="button" className="org-button" data-testid="asset-lookup-toggle" aria-expanded={open}
        aria-controls={panelId} onClick={() => setOpen(value => !value)}>
        설치본 ID 조회
      </button>
      <div id={panelId} hidden={!open}>{open && <AssetLookupForm key={context} {...props} />}</div>
      {session.assetBatchSupported === true && inventory.getAssetBatch &&
        <AssetBatchPanel key={context}
          inventory={inventory} session={session} onAccessError={props.onAccessError} />}
    </section>
  );
}
