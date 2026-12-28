import { useCallback, useId, useState } from "react";
import { validTeamBookAuditPage } from "../../../management/teamBookAudit.ts";
import type {
  Inventory, InventoryError, InventoryResult, ManagementSession, TeamBookAuditItem, TeamBookAuditPage,
} from "./contracts.ts";
import { useLoad } from "./useLoad.ts";

const KST = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const UNAVAILABLE = { ok: false, error: { status: 503, code: "unavailable" } } as const;

interface PairRequest {
  readonly item: TeamBookAuditItem;
  readonly inventory: Pick<Inventory, "listTeamBookAudit">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

async function readPair(
  { item, inventory, session, onAccessError }: PairRequest,
  signal: AbortSignal,
): Promise<InventoryResult<TeamBookAuditPage>> {
  const query = {
    device: item.id, team: item.teamId, generation: item.generation, site: item.siteId,
    grant: item.grantId, action: null, cursor: null,
  };
  if (!session.scope.sites.some(site => site.id === query.site)) return UNAVAILABLE;

  const result = await inventory.listTeamBookAudit?.(query, { scopeRevision: session.scopeRevision, signal });
  if (result && !result.ok) {
    if (result.error.status === 401 || result.error.status === 403) onAccessError(result.error);
    return result;
  }
  if (!result || signal.aborted || !validTeamBookAuditPage(result.data, query) ||
      result.data.scopeRevision !== session.scopeRevision || !result.data.items.some(record =>
        record.action === item.action && record.recordedAt === item.recordedAt &&
        record.expiresAt === item.expiresAt && record.id === item.id && record.teamId === item.teamId &&
        record.siteId === item.siteId && record.generation === item.generation &&
        record.grantId === item.grantId && record.actor === item.actor)) return UNAVAILABLE;
  return result;
}

export function AuditTime({ value }: { readonly value: string }) {
  return <time dateTime={value}>{KST.format(new Date(value))} KST</time>;
}

function PairDetails({ item, inventory, session, onAccessError }: PairRequest) {
  const [attempt, setAttempt] = useState(0);
  const run = useCallback((signal: AbortSignal) => readPair({ item, inventory, session, onAccessError }, signal),
    [item, inventory, session, onAccessError]);
  const state = useLoad(String(attempt), run);
  if (state.kind === "error") return <div role="alert">
    <p>공유·회수 기록을 확인할 수 없습니다.</p>
    <button className="org-button" type="button" onClick={() => setAttempt(current => current + 1)}>다시 조회</button>
  </div>;
  if (state.kind !== "ready" || state.refreshing) return <p role="status">공유·회수 기록을 조회하는 중입니다.</p>;

  const share = state.data.items.find(record => record.action === "share");
  const revoke = state.data.items.find(record => record.action === "revoke");
  return <div data-testid="team-audit-pair">
    {share && <p>공유 시각 <AuditTime value={share.recordedAt} /> · 기록 주체 {share.actor === "self" ? "본인" : "다른 관리자"}</p>}
    {revoke
      ? <p>직접 회수 시각 <AuditTime value={revoke.recordedAt} /> · 기록 주체 {revoke.actor === "self" ? "본인" : "다른 관리자"}</p>
      : <p>직접 회수 기록 없음</p>}
    <p>이 기록으로 현재 공유 효력을 판단할 수 없습니다. 만료나 배정 변경은 직접 회수와 별개입니다.</p>
  </div>;
}

export function GrantAuditPair({ open, onToggle, ...request }: PairRequest & {
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const id = useId();
  return <>
    <button className="org-button" type="button" data-testid="team-audit-pair-toggle"
      aria-expanded={open} aria-controls={id} onClick={onToggle}>{open ? "접기" : "공유·회수 대조"}</button>
    <div id={id} hidden={!open}>{open && <PairDetails {...request} />}</div>
  </>;
}
