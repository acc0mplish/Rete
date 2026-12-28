import { useLayoutEffect, useRef, useState } from "react";
import type {
  DeviceRow, GroupImpactCounts, GroupImpactPage, GroupImpactRequest, GroupImpactResult,
  Inventory, InventoryError, ScopeRevision,
} from "./contracts.ts";
import { GroupReview } from "./GroupReview.tsx";
import { watchTime } from "./WatchAttempts.tsx";
import "./groupImpact.css";

export type GroupImpactAccess = {
  inventory: Pick<Inventory, "previewGroupImpact">;
  scopeRevision: ScopeRevision;
  includeTeamShares?: boolean;
  onAccessError: (error: InventoryError) => void;
};
type ImpactRow = Pick<DeviceRow, "id" | "editVersion" | "site" | "group">;
type Props = GroupImpactAccess & GroupImpactRequest & { rows: readonly ImpactRow[] };
type Result = GroupImpactResult;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function matches(page: GroupImpactPage, props: Props) {
  const { rows, targets, group, scopeRevision, includeTeamShares } = props;
  if (page.scopeRevision !== scopeRevision || page.group !== group ||
      page.siteId !== rows[0]?.site.id || page.items.length !== targets.length || rows.length !== targets.length) {
    return false;
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  return targets.every(({ id, editVersion }, index) => {
    const row = byId.get(id);
    const item = page.items[index];
    return row?.site.id === page.siteId && row.editVersion === editVersion &&
      item?.id === id && item.editVersion === editVersion && item.changed === ((row.group?.label ?? null) !== group) &&
      (includeTeamShares === true ? typeof item.teamShares === "number" : item.teamShares === undefined) &&
      (row.group != null ||
        (item.before.inventory === 0 && item.before.policy === 0 && item.before.watches === 0));
  });
}

export async function readGroupImpact(props: Props, signal: AbortSignal, publish: (result: Result) => void) {
  const { inventory, scopeRevision, includeTeamShares, onAccessError, targets, group } = props;
  const request = includeTeamShares === true
    ? { scopeRevision, signal, includeTeamShares: true }
    : { scopeRevision, signal };
  let result: Result;
  try {
    result = await inventory.previewGroupImpact?.({ targets, group }, request) ?? unavailable;
  } catch {
    result = unavailable;
  }
  if (!result.ok && (result.error.status === 401 || result.error.status === 403)) onAccessError(result.error);
  if (signal.aborted) return;
  publish(result.ok && !matches(result.data, props) ? unavailable : result);
}

function Counts({ counts }: { counts: GroupImpactCounts }) {
  return <>자산 {counts.inventory} · 정책 {counts.policy} · 보고 확인 작업 {counts.watches}</>;
}

export function GroupImpactResults({ page, siteLabel, includeTeamShares }: {
  page: GroupImpactPage;
  siteLabel: string;
  includeTeamShares?: boolean;
}) {
  const rowRefs = useRef(new Map<string, HTMLLIElement>());

  function jumpToRow(id: string) {
    rowRefs.current.get(id)?.focus();
  }

  return <div data-testid="group-impact-result">
    <p>조회 범위 · {siteLabel} · 예정 그룹 {page.group ?? "미지정"} · {page.items.length}대</p>
    <p>기준 시각 {watchTime(page.asOf)}</p>
    {includeTeamShares && <div data-testid="group-share-summary">
      <p>전체 현재 유효 팀 주소록 공유 {page.items.reduce((total, item) => total + (item.teamShares ?? 0), 0)}건</p>
      <p>그룹 변경 시 해제 예정 {page.items.reduce((total, item) =>
        total + (item.changed ? (item.teamShares ?? 0) : 0), 0)}건</p>
      <p>저장 전 기준 시각에 그룹 변경만 가정한 예상치입니다. 조회 후 공유가 추가·회수·만료될 수 있습니다.</p>
      <p>그룹이 같아도 별칭·담당자·태그 등 다른 분류 항목을 변경하면 공유가 해제될 수 있습니다.</p>
    </div>}
    <GroupReview page={page} includeTeamShares={includeTeamShares === true} onJump={jumpToRow} />
    <ul className="rm-group-impact-rows">
      {page.items.map(item => <li key={item.id} data-testid="group-impact-row" tabIndex={-1} ref={node => {
        if (node) rowRefs.current.set(item.id, node);
        else rowRefs.current.delete(item.id);
      }}>
        <strong>{item.id} · {item.changed ? "그룹 변경" : "변경 없음"}</strong>
        <p>현재 · <Counts counts={item.before} /></p>
        <p>변경 후 · <Counts counts={page.after} /></p>
        {includeTeamShares && <p data-testid="group-share-row">
          현재 유효 팀 주소록 공유 {item.teamShares}건 · 그룹 변경 시 해제 예정 {item.changed ? item.teamShares : 0}건
        </p>}
        {item.changed && <p>그룹이 변경되면 기존 보고 확인 이력은 승계되지 않습니다. 변경 후에는 새로 생성된 보고 확인 작업만 조회할 수 있습니다.</p>}
      </li>)}
    </ul>
  </div>;
}

function ImpactPanel(props: Props) {
  const active = useRef<AbortController | null>(null);
  const [result, setResult] = useState<Result | "loading" | null>(null);
  const subject = props.includeTeamShares ? "서비스 조회 범위 및 팀 주소록 공유" : "서비스 조회 범위";
  useLayoutEffect(() => {
    setResult(null);
    return () => active.current?.abort();
  }, [props.inventory, props.onAccessError]);

  function read() {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setResult("loading");
    void readGroupImpact(props, controller.signal, setResult);
  }

  return <div className="rm-group-impact">
    <p>현재 유효한 서비스 읽기 설정 수입니다. 사용자 권한, 원격 접속 및 정책 적용은 별도입니다.</p>
    <div className="rm-assignment-actions">
      <button type="button" data-testid="group-impact-read" onClick={read}>
        {subject}{result && result !== "loading" ? " 다시 확인" : " 확인"}
      </button>
    </div>
    {result === "loading" ? <p role="status">{subject}를 확인 중입니다.</p>
      : result?.ok ? <GroupImpactResults page={result.data} siteLabel={props.rows[0].site.label}
        includeTeamShares={props.includeTeamShares} />
        : result && <p role="alert">{result.error.status === 404 || result.error.status === 409
          ? "기기 목록을 새로고침한 뒤 분류 변경을 다시 확인하세요."
          : result.error.status === 400 ? "그룹 및 대상 기기를 다시 확인하세요."
            : `${subject}를 확인할 수 없습니다.`}</p>}
  </div>;
}

export function GroupImpact(props: Props) {
  const { scopeRevision, group, targets, rows, includeTeamShares } = props;
  const key = JSON.stringify([scopeRevision, group, includeTeamShares === true, targets, rows.map(row =>
    [row.id, row.editVersion, row.site.id, row.group?.label ?? null])]);
  return <ImpactPanel key={key} {...props} />;
}
