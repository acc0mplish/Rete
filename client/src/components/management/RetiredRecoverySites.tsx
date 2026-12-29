import { useId } from "react";
import type { RetiredPage, RetiredRecoveryState } from "./contracts.ts";

export const RECOVERY_LABELS = {
  pending: "현장 회수 대기",
  confirmed: "실물 회수 확인 기록",
  unknown: "회수 여부 미확인",
} satisfies Record<RetiredRecoveryState, string>;

const RECOVERY_STATES = ["pending", "confirmed", "unknown"] as const;

export function RetiredRecoverySites({ rows, sites, canDrill, onDrill }: {
  rows: NonNullable<RetiredPage["recoverySites"]>;
  sites: ReadonlyMap<string, string>;
  canDrill: boolean;
  onDrill: (siteId: string, state: RetiredRecoveryState) => void;
}) {
  const titleId = useId();
  const drillHintId = useId();

  return (
    <section className="retired-recovery-sites" aria-labelledby={titleId}>
      <h3 id={titleId}>사업장별 회수 집계</h3>
      <p>현재 조회 조건의 전체 페이지를 합산한 결과입니다. 회수 상태 필터는 집계에 적용하지 않습니다.</p>
      {!canDrill && <p id={drillHintId}>기기를 조회하려면 변경한 조회 조건을 적용하거나 초기화하세요.</p>}
      {rows.length === 0 ? (
        <p>집계할 퇴역 기기가 없습니다.</p>
      ) : (
        <ul className="retired-rows">
          {rows.map(row => {
            const siteName = sites.get(row.siteId);
            return (
              <li key={row.siteId} className="retired-row" data-testid="retired-recovery-site-row">
                <strong>{siteName}</strong>
                <div>사업장 ID {row.siteId}</div>
                <dl className="retired-recovery-counts">
                  {RECOVERY_STATES.map(state => (
                    <div key={state}>
                      <dt>{RECOVERY_LABELS[state]}</dt>
                      <dd>{row[state]}대</dd>
                      {row[state] > 0 && (
                        <dd>
                          <button
                            className="org-button"
                            type="button"
                            data-testid={`retired-drill-${state}`}
                            aria-label={`${siteName ?? "사업장"} (ID ${row.siteId}) ${RECOVERY_LABELS[state]} ${row[state]}대 기기 조회`}
                            aria-describedby={canDrill ? undefined : drillHintId}
                            disabled={!canDrill}
                            onClick={() => onDrill(row.siteId, state)}
                          >
                            기기 조회
                          </button>
                        </dd>
                      )}
                    </div>
                  ))}
                </dl>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
