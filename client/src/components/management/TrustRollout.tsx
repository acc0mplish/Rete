import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Inventory, InventoryError, LiveInventoryRequest, LoadState, ManagementSession, ScopeRevision } from "./contracts.ts";
import type { TrustRolloutPage } from "./trustRolloutTypes.ts";
import { TrustRolloutRows } from "./TrustRolloutRows.tsx";
import "./trustRollout.css";

const PAGE_SIZE = 20;
const CHANGED = "교체 기준 번호가 바뀌었습니다. 첫 페이지에서 다시 확인해 주세요.";
const SCOPE_CHANGED = "권한 범위가 바뀌었거나 조회 권한이 없습니다.";
const FAILED = "조직 신뢰 교체 정보를 불러오지 못했습니다. 다시 시도해 주세요.";

type Read = NonNullable<Inventory<LiveInventoryRequest>["getTrustRollout"]>;
type PanelProps = {
  read: Read;
  scopeRevision: ScopeRevision;
  checking: boolean;
  onAccessError: (error: InventoryError) => void;
};

export function OrganizationTrustRollout({
  inventory, account, sessionKey, sessionRevision, liveSession, checking, onAccessError,
}: Pick<PanelProps, "checking" | "onAccessError"> & {
  inventory: Inventory<LiveInventoryRequest>;
  account: ManagementSession;
  sessionKey: string | null;
  sessionRevision?: string;
  liveSession?: LoadState<ManagementSession>;
}) {
  // The live wrapper withholds the separate revision prop during background revalidation.
  const retainedRevision = liveSession?.kind === "ready" && "sessionRevision" in liveSession &&
    typeof liveSession.sessionRevision === "string" ? liveSession.sessionRevision : undefined;
  const read = inventory.getTrustRollout;
  if (!read || sessionKey === null || !account.permissions.organization || account.principal.role !== "admin") return null;
  return <TrustRollout key={JSON.stringify([sessionKey, sessionRevision ?? retainedRevision])}
    read={read} scopeRevision={account.scopeRevision} checking={checking} onAccessError={onAccessError} />;
}

type PanelState =
  | { kind: "closed" }
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "ready"; page: TrustRolloutPage };

function TrustRollout({ read, scopeRevision, checking, onAccessError }: PanelProps) {
  const panelId = useId();
  const [state, setState] = useState<PanelState>({ kind: "closed" });
  const request = useRef<AbortController | null>(null);
  const revision = useRef<number | null | undefined>(undefined);

  useLayoutEffect(() => {
    setState(previous => previous.kind === "loading"
      ? { kind: "error", message: FAILED } : previous);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [read, scopeRevision]);

  useLayoutEffect(() => {
    if (!checking || !request.current) return;
    request.current.abort();
    request.current = null;
    setState({ kind: "error", message: "세션 확인으로 조회가 중단되었습니다. 첫 페이지를 다시 조회해 주세요." });
  }, [checking]);

  async function load(offset: number) {
    if (checking) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const current = () => request.current === controller && !controller.signal.aborted;
    setState({ kind: "loading" });
    try {
      const result = await read(offset, { scopeRevision, signal: controller.signal });
      if (!current()) return;
      if (!result.ok) {
        const { error } = result;
        if (error.status === 401 || error.status === 403) onAccessError(error);
        const scopeChanged = error.status === 403 || error.code === "cursor-expired";
        if (scopeChanged) revision.current = undefined;
        setState({ kind: "error", message: scopeChanged ? SCOPE_CHANGED : FAILED });
        return;
      }

      const page = result.data;
      if (page.scopeRevision !== scopeRevision) {
        revision.current = undefined;
        setState({ kind: "error", message: SCOPE_CHANGED });
        return;
      }
      if (offset !== 0 && revision.current !== page.revision) {
        revision.current = undefined;
        setState({ kind: "error", message: CHANGED });
        return;
      }
      revision.current = page.revision;
      setState({ kind: "ready", page });
    } catch {
      if (current()) setState({ kind: "error", message: FAILED });
    } finally {
      if (current()) request.current = null;
    }
  }

  const open = state.kind !== "closed";
  function toggle() {
    if (!open) {
      void load(0);
      return;
    }
    request.current?.abort();
    request.current = null;
    revision.current = undefined;
    setState({ kind: "closed" });
  }

  const page = state.kind === "ready" ? state.page : null;
  const offset = page?.offset ?? 0;
  const busy = state.kind === "loading" || checking;

  return (
    <section className="mgmt-trust-rollout org-card">
      <h2 className="org-card__title">
        <button type="button" className="org-button" data-testid="trust-rollout-toggle"
          aria-expanded={open} aria-controls={panelId} disabled={checking} onClick={toggle}>
          조직 신뢰 교체 점검
        </button>
      </h2>
      <div id={panelId} hidden={!open} data-testid={open ? "trust-rollout" : undefined}>
        {open && <>
          <p>중계 지문은 중계 연결 대상을 식별하고, 조직 등록 키는 기기가 신뢰할 조직을 식별합니다.</p>
          <p>표본 생성 시각과 서버 수신 시각은 다릅니다. 보고가 오래됐는지는 서버 수신 시각을 180초 기준으로 비교합니다.</p>
          <p>키 일치 보고만으로 서명 검증, 독립 승인, 기존 키 폐기 또는 세션 종료를 확인할 수 없습니다.
            조회 결과로 기존 키를 폐기할 수 없습니다.</p>
          <button type="button" className="org-button" data-testid="trust-rollout-refresh"
            disabled={busy} onClick={() => void load(offset)}>
            {state.kind === "error" ? "다시 시도" : "새로고침"}
          </button>
          {state.kind === "loading" && <p role="status">조직 신뢰 교체 정보를 불러오는 중입니다.</p>}
          {state.kind === "error" && <p role="alert">{state.message}</p>}
          {page && <div>
            {page.revision === null ? <p role="status">조직 신뢰 교체가 설정되지 않았습니다.</p> : <>
              <p>기준 번호 {page.revision} · 전체 {page.total}대</p>
              <p role="status">응답 기준 시각 <time dateTime={page.asOf}>{page.asOf}</time> · 각 조회는 해당 시점의 자료입니다.</p>
              {page.total === 0 && <p>등록된 기기가 없습니다.</p>}
              <TrustRolloutRows page={page} />
              {page.counts.unexpected > 0 && <p>다른 키를 보고한 기기는 승인된 조직 등록 경로부터 다시 확인해 주세요.</p>}
            </>}
          </div>}
          {page && page.total > 0 && <nav aria-label="조직 신뢰 교체 점검 페이지">
            <button type="button" className="org-button" data-testid="trust-rollout-prev"
              disabled={busy || offset === 0} onClick={() => void load(offset - PAGE_SIZE)}>이전</button>
            <button type="button" className="org-button" data-testid="trust-rollout-next"
              disabled={busy || offset + page.items.length >= page.total}
              onClick={() => void load(offset + PAGE_SIZE)}>다음</button>
          </nav>}
        </>}
      </div>
    </section>
  );
}
