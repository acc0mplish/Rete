import { useLayoutEffect, useRef, useState } from "react";
import type {
  DeviceRow, GroupImpactCounts, GroupImpactPage, GroupImpactRequest, GroupImpactResult,
  Inventory, InventoryError, ScopeRevision,
} from "./contracts.ts";
import "./groupImpact.css";

export type GroupImpactAccess = {
  inventory: Pick<Inventory, "previewGroupImpact">;
  scopeRevision: ScopeRevision;
  onAccessError: (error: InventoryError) => void;
};
type ImpactRow = Pick<DeviceRow, "id" | "editVersion" | "site" | "group">;
type Props = GroupImpactAccess & GroupImpactRequest & { rows: readonly ImpactRow[] };
type Result = GroupImpactResult;
const unavailable = { ok: false, error: { status: 503, code: "unavailable" } } as const;

function matches(page: GroupImpactPage, props: Props) {
  const { rows, targets, group, scopeRevision } = props;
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
      (row.group != null ||
        (item.before.inventory === 0 && item.before.policy === 0 && item.before.watches === 0));
  });
}

export async function readGroupImpact(props: Props, signal: AbortSignal, publish: (result: Result) => void) {
  const { inventory, scopeRevision, onAccessError, targets, group } = props;
  let result: Result;
  try {
    result = await inventory.previewGroupImpact?.({ targets, group }, { scopeRevision, signal }) ?? unavailable;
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

export function GroupImpactResults({ page, siteLabel }: { page: GroupImpactPage; siteLabel: string }) {
  return <div data-testid="group-impact-result">
    <p>조회 범위 · {siteLabel} · 예정 그룹 {page.group ?? "미지정"} · {page.items.length}대</p>
    <p>기준 시각 <time dateTime={page.asOf}>{page.asOf}</time></p>
    <ul className="rm-group-impact-rows">
      {page.items.map(item => <li key={item.id} data-testid="group-impact-row">
        <strong>{item.id} · {item.changed ? "그룹 변경" : "변경 없음"}</strong>
        <p>현재 · <Counts counts={item.before} /></p>
        <p>변경 후 · <Counts counts={page.after} /></p>
        {item.changed && <p>그룹이 변경되면 기존 보고 확인 이력은 승계되지 않습니다. 변경 후에는 새로 생성된 보고 확인 작업만 조회할 수 있습니다.</p>}
      </li>)}
    </ul>
  </div>;
}

function ImpactPanel(props: Props) {
  const active = useRef<AbortController | null>(null);
  const [result, setResult] = useState<Result | "loading" | null>(null);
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
        {result && result !== "loading" ? "서비스 조회 범위 다시 확인" : "서비스 조회 범위 확인"}
      </button>
    </div>
    {result === "loading" ? <p role="status">서비스 조회 범위를 확인 중입니다.</p>
      : result?.ok ? <GroupImpactResults page={result.data} siteLabel={props.rows[0].site.label} />
        : result && <p role="alert">{result.error.status === 404 || result.error.status === 409
          ? "기기 목록을 새로고침한 뒤 분류 변경을 다시 확인하세요."
          : result.error.status === 400 ? "그룹 및 대상 기기를 다시 확인하세요."
            : "서비스 조회 범위를 확인할 수 없습니다."}</p>}
  </div>;
}

export function GroupImpact(props: Props) {
  const { scopeRevision, group, targets, rows } = props;
  const key = JSON.stringify([scopeRevision, group, targets, rows.map(row =>
    [row.id, row.editVersion, row.site.id, row.group?.label ?? null])]);
  return <ImpactPanel key={key} {...props} />;
}
