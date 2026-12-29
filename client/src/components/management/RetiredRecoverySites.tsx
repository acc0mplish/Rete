import { useId } from "react";
import type { RetiredPage, RetiredRecoveryState } from "./contracts.ts";

export const RECOVERY_LABELS = {
  pending: "현장 회수 대기",
  confirmed: "실물 회수 확인 기록",
  unknown: "회수 여부 미확인",
} satisfies Record<RetiredRecoveryState, string>;

export function RetiredRecoverySites({ rows, sites }: {
  rows: NonNullable<RetiredPage["recoverySites"]>;
  sites: ReadonlyMap<string, string>;
}) {
  const titleId = useId();

  return (
    <section className="retired-recovery-sites" aria-labelledby={titleId}>
      <h3 id={titleId}>사업장별 회수 집계</h3>
      <p>현재 조회 조건의 전체 페이지를 합산한 결과입니다. 회수 상태 필터는 집계에 적용하지 않습니다.</p>
      {rows.length === 0 ? (
        <p>집계할 퇴역 기기가 없습니다.</p>
      ) : (
        <ul className="retired-rows">
          {rows.map(row => (
            <li key={row.siteId} className="retired-row" data-testid="retired-recovery-site-row">
              <strong>{sites.get(row.siteId)}</strong>
              <div>사업장 ID {row.siteId}</div>
              <dl className="retired-recovery-counts">
                <div><dt>{RECOVERY_LABELS.pending}</dt><dd>{row.pending}대</dd></div>
                <div><dt>{RECOVERY_LABELS.confirmed}</dt><dd>{row.confirmed}대</dd></div>
                <div><dt>{RECOVERY_LABELS.unknown}</dt><dd>{row.unknown}대</dd></div>
              </dl>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
