import { useCallback, useId, useState } from "react";
import type { Inventory, InventoryError, ManagementSession, RetiredInstallation } from "./contracts.ts";
import { readRetiredShares } from "./retiredShares.ts";
import { TeamBookAuditRow } from "./TeamBookAudit.tsx";
import { useLoad } from "./useLoad.ts";

interface Props {
  readonly row: RetiredInstallation;
  readonly inventory: Pick<Inventory, "listTeamBookAudit">;
  readonly session: ManagementSession;
  readonly onAccessError: (error: InventoryError) => void;
}

export function RetiredShareAudit(props: Props) {
  const { inventory, session, row } = props;
  const sites = session.scope.sites;
  if (session.principal.role !== "admin" || !session.permissions.organization ||
      typeof inventory.listTeamBookAudit !== "function" || !sites.some(site => site.id === row.siteId)) return null;

  return <RetiredShareDisclosure key={JSON.stringify([
    session.principal.id, session.organization.id, session.scopeRevision, sites.map(site => site.id),
    row.id, row.siteId, row.generation,
  ])} {...props} />;
}

function RetiredShareDisclosure(props: Props) {
  const panelId = useId();
  const [open, setOpen] = useState(false);
  return <section className="retired-share-audit">
    <button className="org-button" type="button" data-testid="retired-share-toggle"
      aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
      퇴역 세대 공유 이력
    </button>
    <div id={panelId} hidden={!open} data-testid={open ? "retired-share-panel" : undefined}>
      {open && <RetiredShareList {...props} />}
    </div>
  </section>;
}

function RetiredShareList({ row, inventory, session, onAccessError }: Props) {
  const [attempt, setAttempt] = useState(0);
  const run = useCallback((signal: AbortSignal) =>
    readRetiredShares({ row, inventory, session, onAccessError }, signal),
  [row, inventory, session, onAccessError]);
  const state = useLoad(String(attempt), run);
  const page = state.kind === "ready" && !state.refreshing ? state.data : null;

  return <>
    <p>퇴역 당시 사업장과 마지막 등록 세대가 일치하는 관리자 직접 공유·회수 기록입니다.
      현재 권한, 자동 공유 해제, 기기 실물 회수 여부는 이 기록으로 확인할 수 없습니다.</p>
    {state.kind === "error" ? <div role="alert">
      <p>퇴역 세대 공유 이력을 불러오지 못했습니다.</p>
      <button className="org-button" type="button" onClick={() => setAttempt(value => value + 1)}>
        다시 시도
      </button>
    </div> : <p role="status">{!page ? "퇴역 세대 공유 이력을 불러오는 중입니다."
      : page.total === 0 ? "공유·회수 기록이 없습니다. 전체 0건"
      : `전체 ${page.total}건 · 최근 ${page.items.length}건`}</p>}
    {page && page.items.length > 0 && <ul className="onboarding-rows">
      {page.items.map(item => <TeamBookAuditRow key={`${item.grantId}:${item.action}`} item={item} />)}
    </ul>}
    {page?.nextCursor && <p>나머지 기록은 조직의 팀 주소록 공유 이력에서 이 기기 ID, 퇴역 세대,
      퇴역 당시 사업장으로 검색하세요. 팀과 동작 조건은 전체로 두세요.</p>}
  </>;
}
