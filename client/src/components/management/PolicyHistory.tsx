import { useState } from "react";
import type { PolicyAction, PolicyHistoryEntry, PolicyModule, RecentReport } from "./contracts.ts";
import "./policyHistory.css";

const modules: readonly [PolicyModule, string][] = [
  ["terminal", "터미널"],
  ["clipboard.text-image", "텍스트·이미지 클립보드"],
];

const actionLabels: Record<PolicyAction, string> = {
  allow: "허용",
  approval_required: "승인 필요",
  deny: "거부",
};

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "Asia/Seoul",
});

export function PolicyReceiptTime({ receivedAt, instant }: { receivedAt: string; instant: number }) {
  if (!Number.isFinite(instant)) return <>기록 없음</>;
  return <time dateTime={receivedAt}>{timestampFormat.format(instant)} KST</time>;
}

const filters = [
  ["all", "전체"],
  ["lower", "버전 하락"],
  ["changed", "동일 버전 유효값 변경"],
  ["missing", "근거 없음"],
] as const;

type ModuleFilter = PolicyModule | "all";
type ConditionFilter = typeof filters[number][0];

export function filterPolicyHistory(
  history: readonly PolicyHistoryEntry[],
  reports: readonly RecentReport[],
  parseTimestamp: (value: string) => number,
  moduleFilter: ModuleFilter,
  conditionFilter: ConditionFilter,
) {
  return history.map(({ sequence, observation }, index) => {
    const { receivedAt } = reports[index];
    const instant = parseTimestamp(receivedAt);
    const older = history[index + 1];
    const priorObservation = older && older.sequence === sequence - 1
      && instant >= parseTimestamp(reports[index + 1].receivedAt) ? older.observation : null;

    const selectedModules = modules
      .filter(([module]) => moduleFilter === "all" || module === moduleFilter)
      .map(([module, label]) => {
        const entry = observation?.[module];
        const prior = priorObservation?.[module];
        const lower = Boolean(entry && prior && entry.version < prior.version);
        const changed = Boolean(entry && prior && entry.version === prior.version && entry.effective !== prior.effective);
        return { module, label, entry, prior, lower, changed };
      });

    return { sequence, observation, receivedAt, instant, selectedModules };
  }).filter(({ selectedModules }) => selectedModules.some(({ entry, lower, changed }) => {
    switch (conditionFilter) {
      case "all": return true;
      case "lower": return lower;
      case "changed": return changed;
      case "missing": return !entry;
    }
  }));
}

export function PolicyHistory({ history, reports, parseTimestamp }: {
  history: readonly PolicyHistoryEntry[];
  reports: readonly RecentReport[];
  parseTimestamp: (value: string) => number;
}) {
  const defaults = { history, reports, module: "all", condition: "all" } as const;
  const [selection, setSelection] = useState<{
    history: typeof history;
    reports: typeof reports;
    module: ModuleFilter;
    condition: ConditionFilter;
  }>(defaults);
  const current = selection.history === history && selection.reports === reports ? selection : defaults;
  if (current !== selection) setSelection(defaults);

  if (!history.length) return null;

  const rows = filterPolicyHistory(history, reports, parseTimestamp, current.module, current.condition);

  return (
    <details className="mgmt-detail__section mgmt-policy-history" data-testid="policy-history">
      <summary data-testid="policy-history-toggle">최근 정책 보고 이력</summary>
      <div className="mgmt-policy-history__filters">
        <label>
          모듈
          <select data-testid="policy-history-module" value={current.module}
            onChange={event => setSelection({ ...current, module: event.currentTarget.value as ModuleFilter })}>
            <option value="all">전체</option>
            {modules.map(([module, label]) => <option key={module} value={module}>{label}</option>)}
          </select>
        </label>
        <label>
          조건
          <select data-testid="policy-history-filter" value={current.condition}
            onChange={event => setSelection({ ...current, condition: event.currentTarget.value as ConditionFilter })}>
            {filters.map(([condition, label]) => <option key={condition} value={condition}>{label}</option>)}
          </select>
        </label>
        <button type="button" data-testid="policy-history-reset" onClick={() => setSelection(defaults)}>
          초기화
        </button>
      </div>
      <p className="mgmt-detail__muted" role="status">
        전체 {history.length}건 중 {rows.length}건 일치
        {rows.length === 0 && " · 조건에 맞는 보고가 없습니다."}
      </p>
      {rows.length > 0 && <ol className="mgmt-detail__reports" role="list">
        {rows.map(({ sequence, observation, receivedAt, instant, selectedModules }) => {
          return (
            <li key={sequence} data-testid="policy-history-row">
              <dl className="mgmt-detail__fields">
                <dt>순번</dt><dd>{sequence}</dd>
                <dt>서버 수신 시각</dt>
                <dd><PolicyReceiptTime receivedAt={receivedAt} instant={instant} /></dd>
              </dl>
              {observation === null && current.module === "all" ? <p className="mgmt-detail__muted mgmt-detail__policy-module">보고 근거 없음</p>
                : selectedModules.map(({ module, label, entry, prior, lower, changed }) => {
                  return (
                    <div className="mgmt-detail__policy-module" key={module}>
                      <h4>{label}</h4>
                      {entry ? (
                        <>
                          <dl className="mgmt-detail__fields">
                            <dt>로컬 설정</dt><dd>{actionLabels[entry.local]}</dd>
                            <dt>유효 설정</dt><dd>{actionLabels[entry.effective]}</dd>
                            <dt>정책 버전</dt><dd>{entry.version}</dd>
                          </dl>
                          {prior && lower && (
                            <p className="mgmt-detail__muted">보고된 정책 버전 하락 ({prior.version} → {entry.version})</p>
                          )}
                          {prior && changed && (
                            <p className="mgmt-detail__muted">
                              동일 버전 유효값 변경 ({actionLabels[prior.effective]} → {actionLabels[entry.effective]})
                            </p>
                          )}
                        </>
                      ) : <p className="mgmt-detail__muted">모듈 보고 근거 없음</p>}
                    </div>
                  );
                })}
            </li>
          );
        })}
      </ol>}
    </details>
  );
}
