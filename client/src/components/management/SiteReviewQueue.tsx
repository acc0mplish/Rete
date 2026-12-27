import { useCallback, useId, useLayoutEffect, useRef, useState, type Ref } from "react";
import type {
  Inventory, InventoryError, InventoryResult, ManagementSession, Option,
  SiteReviewAccess, SiteReviewQueueItem, SiteReviewQueuePage, SiteReviewQueueStatus,
} from "./contracts.ts";
import { SiteReviewContent } from "./SiteReviewPanel.tsx";
import { useLoad } from "./useLoad.ts";
import { useSiteReview } from "./useSiteReview.ts";
import "./siteReviewQueue.css";

const PAGE_SIZE = 10;
const STATUSES = {
  new: "미확인",
  unclaimed: "인수 대기",
  mine: "내 담당",
  other: "다른 담당",
} as const satisfies Record<SiteReviewQueueStatus, string>;
const CAUSES = {
  "collection-outage": "수집 장애",
  "report-delay": "보고 지연",
} as const satisfies Record<SiteReviewQueueItem["cause"], string>;
const statuses = Object.keys(STATUSES) as SiteReviewQueueStatus[];
const time = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});
const number = new Intl.NumberFormat("ko-KR");

type QueueInventory = Pick<Inventory, "getSiteReviewQueue" | "getSiteReview" | "reviewSite">;
type QueueProps = {
  inventory: QueueInventory;
  session: ManagementSession;
  onAccessError: (error: InventoryError) => void;
};
type Filters = {
  status: SiteReviewQueueStatus | "all";
  cause: SiteReviewQueueItem["cause"] | "all";
};

export async function loadSiteReviewQueue(
  inventory: QueueInventory,
  session: ManagementSession,
  signal: AbortSignal,
  onAccessError: QueueProps["onAccessError"],
): Promise<InventoryResult<SiteReviewQueuePage>> {
  const { scopeRevision } = session;
  const response = await inventory.getSiteReviewQueue?.({ scopeRevision, signal });
  if (!response) return { ok: false, error: { status: 503, code: "unavailable" } };

  let result = response;
  if (response.ok) {
    const allowed = new Set(session.scope.sites.map(site => site.id));
    if (response.data.scopeRevision !== scopeRevision ||
        response.data.items.some(item => !allowed.has(item.siteId))) {
      result = { ok: false, error: { status: 403, code: "forbidden" } };
    } else if (response.data.items.length > allowed.size) {
      result = { ok: false, error: { status: 503, code: "unavailable" } };
    }
  }
  // The shell handles authorization failures from the originating session, even after cancellation.
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  return result;
}

export function reviewQueueSiteOptions(sites: readonly Option[]): ReadonlyMap<string, Option> {
  const counts = new Map<string, number>();
  const labels = sites.map(site => {
    const label = site.label.trim() || site.id;
    counts.set(label, (counts.get(label) ?? 0) + 1);
    return { id: site.id, label };
  });
  return new Map(labels.map(site => [
    site.id,
    { ...site, label: counts.get(site.label) === 1 ? site.label : `${site.label} (${site.id})` },
  ]));
}

export function SiteReviewQueueResults({ page, sites, filters, limit, onOpen, onMore, returnSiteId, rowFocus }: {
  page: SiteReviewQueuePage;
  sites: ReadonlyMap<string, Option>;
  filters: Filters;
  limit: number;
  onOpen: (site: Option) => void;
  onMore: () => void;
  returnSiteId?: string | null;
  rowFocus?: Ref<HTMLButtonElement>;
}) {
  const counts = { new: 0, unclaimed: 0, mine: 0, other: 0 };
  let affected = 0;
  for (const item of page.items) {
    counts[item.status]++;
    affected += item.affected;
  }
  const rows = page.items.filter(item =>
    (filters.status === "all" || item.status === filters.status) &&
    (filters.cause === "all" || item.cause === filters.cause));
  return <>
    <p>집계 시각 <time dateTime={page.asOf} title={page.asOf}>{time.format(new Date(page.asOf))} KST</time></p>
    <dl className="site-review-queue__totals">
      {statuses.map(status => (
        <div key={status}><dt>{STATUSES[status]}</dt><dd>{number.format(counts[status])}곳</dd></div>
      ))}
      <div><dt>영향 기기 합계</dt><dd>{number.format(affected)}대</dd></div>
    </dl>
    {rows.length === 0 && <p role="status">
      {page.items.length === 0 ? "확인할 사업장 진단이 없습니다." : "필터에 해당하는 사업장이 없습니다."}
    </p>}
    {rows.length > 0 && <ul className="site-review-queue__rows">
      {rows.slice(0, limit).map(item => {
        const site = sites.get(item.siteId)!;
        return <li key={item.siteId} data-testid="review-queue-row" data-site-id={item.siteId}>
          <div>
            <h3>{site.label}</h3>
            <p>{STATUSES[item.status]} · {CAUSES[item.cause]} · 영향 기기 {number.format(item.affected)}대</p>
          </div>
          <button type="button" className="org-button" data-testid="review-queue-open"
            aria-label={`${site.label} 전체 진단 열기`} ref={site.id === returnSiteId ? rowFocus : undefined}
            onClick={() => onOpen(site)}>전체 진단 열기</button>
        </li>;
      })}
    </ul>}
    {rows.length > limit && <button type="button" className="org-button" data-testid="review-queue-more"
      onClick={onMore}>더 보기</button>}
  </>;
}

function QueueList({ inventory, session, onAccessError, filters, onFilter, onOpen, returnSiteId }: QueueProps & {
  filters: Filters;
  onFilter: (filters: Filters) => void;
  onOpen: (site: Option) => void;
  returnSiteId: string | null;
}) {
  const [version, setVersion] = useState(0);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const refresh = useRef<HTMLButtonElement>(null);
  const rowFocus = useRef<HTMLButtonElement>(null);
  const load = useCallback((signal: AbortSignal) => loadSiteReviewQueue(inventory, session, signal, onAccessError),
    [inventory, session, onAccessError]);
  const state = useLoad(String(version), load);
  const ready = state.kind === "ready" && !state.refreshing;

  useLayoutEffect(() => {
    if (returnSiteId !== null) refresh.current?.focus();
  }, [returnSiteId]);
  useLayoutEffect(() => {
    if (version === 0 && ready && refresh.current === document.activeElement) rowFocus.current?.focus();
  }, [ready, version]);

  function changeFilter(next: Filters) {
    onFilter(next);
    setLimit(PAGE_SIZE);
  }

  return <div className="site-review-queue__content">
    <div className="site-review-queue__controls">
      <label>상태
        <select data-testid="review-queue-status" value={filters.status}
          onChange={event => changeFilter({ ...filters, status: event.currentTarget.value as Filters["status"] })}>
          <option value="all">전체</option>
          {statuses.map(status => <option key={status} value={status}>{STATUSES[status]}</option>)}
        </select>
      </label>
      <label>원인
        <select data-testid="review-queue-cause" value={filters.cause}
          onChange={event => changeFilter({ ...filters, cause: event.currentTarget.value as Filters["cause"] })}>
          <option value="all">전체</option>
          <option value="collection-outage">{CAUSES["collection-outage"]}</option>
          <option value="report-delay">{CAUSES["report-delay"]}</option>
        </select>
      </label>
      <button type="button" className="org-button" data-testid="review-queue-refresh" ref={refresh}
        onClick={() => setVersion(value => value + 1)}>
        {state.kind === "error" ? "다시 시도" : "새로고침"}
      </button>
    </div>
    {state.kind === "error" && <p role="alert">장애 확인 대기열을 불러오지 못했습니다.</p>}
    {!ready && state.kind !== "error" && <p role="status">장애 확인 대기열을 불러오는 중입니다.</p>}
    {ready && <SiteReviewQueueResults page={state.data} sites={reviewQueueSiteOptions(session.scope.sites)}
      filters={filters} limit={limit} onOpen={onOpen} onMore={() => setLimit(value => value + PAGE_SIZE)}
      returnSiteId={returnSiteId} rowFocus={rowFocus} />}
  </div>;
}

function QueueDetail({ site, access, onBack, onSavingChange }: {
  site: Option;
  access: SiteReviewAccess;
  onBack: () => void;
  onSavingChange: (saving: boolean) => void;
}) {
  const heading = useId();
  const panel = useRef<HTMLElement>(null);
  const { state, reload, submit } = useSiteReview(site.id, access);
  const saving = state.kind === "saving";
  useLayoutEffect(() => { panel.current?.focus(); }, []);
  useLayoutEffect(() => { onSavingChange(saving); }, [onSavingChange, saving]);

  function act(action: () => void) {
    panel.current?.focus();
    action();
  }

  return <section className="rm-site-review" data-testid="site-review" ref={panel} tabIndex={-1}
    aria-labelledby={heading}>
    <h3 id={heading}>{site.label} 전체 진단</h3>
    <button type="button" className="org-button" data-testid="review-queue-back" disabled={saving}
      onClick={onBack}>대기열로 돌아가기</button>
    <SiteReviewContent state={state} onReload={() => act(reload)}
      onAcknowledge={() => act(() => submit("acknowledge"))} onClaim={() => act(() => submit("claim"))} />
  </section>;
}

export function SiteReviewQueue(props: QueueProps) {
  const { session, inventory, onAccessError } = props;
  const id = useId();
  const [open, setOpen] = useState(false);
  const [site, setSite] = useState<Option | null>(null);
  const [returnSiteId, setReturnSiteId] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>({ status: "all", cause: "all" });
  const [saving, setSaving] = useState(false);
  if (session.principal.role !== "admin" || !session.permissions.organization ||
      !inventory.getSiteReviewQueue || !inventory.getSiteReview || !inventory.reviewSite) return null;

  function toggle() {
    setOpen(value => !value);
    setSite(null);
    setReturnSiteId(null);
    setFilters({ status: "all", cause: "all" });
  }

  return <section className="org-card site-review-queue" aria-labelledby={`${id}-title`}>
    <header className="org-card__head">
      <h2 id={`${id}-title`} className="org-card__title">장애 확인 대기열</h2>
      <button type="button" className="org-button" data-testid="review-queue-toggle"
        aria-expanded={open} aria-controls={id} disabled={saving} onClick={toggle}>
        {open ? "대기열 닫기" : "대기열 열기"}
      </button>
    </header>
    <div id={id} hidden={!open}>
      {open && (site
        ? <QueueDetail site={site} access={{ inventory, scopeRevision: session.scopeRevision, onAccessError }}
          onBack={() => { setReturnSiteId(site.id); setSite(null); }} onSavingChange={setSaving} />
        : <QueueList {...props} filters={filters} onFilter={setFilters} onOpen={setSite}
          returnSiteId={returnSiteId} />)}
    </div>
  </section>;
}
