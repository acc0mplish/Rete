import { useId } from "react";
import type { SiteDiagnostic } from "./contracts.ts";
import {
  incidentCauseLabels,
  incidentCauses,
  summarizeIncidentGroups,
  type IncidentFilter,
} from "../../../management/incidentSummary.ts";
import "./incidentSummary.css";

const numbers = new Intl.NumberFormat("ko-KR");
const timestamps = new Intl.DateTimeFormat("ko-KR", {
  timeZone: "Asia/Seoul", dateStyle: "medium", timeStyle: "short",
});

function ConfirmedAt({ value }: { readonly value: string }) {
  return <time dateTime={value} title={value}>{timestamps.format(new Date(value))} (KST)</time>;
}

export function IncidentSummary({ entries, filter = "all", excludesSuspended }: {
  readonly entries: readonly SiteDiagnostic[];
  readonly filter?: IncidentFilter;
  readonly excludesSuspended?: boolean;
}) {
  const headingId = useId();
  const summary = summarizeIncidentGroups(entries, filter);
  const activeLabel = summary.filter === "all" ? "전체" : incidentCauseLabels[summary.filter];

  return (
    <section className="rm-incident-summary" data-testid="incident-summary" aria-labelledby={headingId}>
      <h3 id={headingId}>장애 집계 요약</h3>
      <p data-testid="incident-summary-source">
        {`자료 출처: 현재 조회 결과의 사업장 진단(siteDiagnostics) · 보고 상태 필터 제외${
          excludesSuspended ? " · 관리 보고 정지 기기 제외" : ""
        }`}
      </p>
      <p>
        {`기준 시각은 현재 목록 조회 응답의 기준 시각(asOf)을 따르며, 값이 없는 항목은 기록 없음으로 표시하고 정상 여부를 단정하지 않습니다.`}
      </p>
      <p data-testid="incident-summary-filter">
        {`현재 원인 필터: ${activeLabel} · 아래 그룹 합계는 원인 필터와 무관한 현재 조회 결과 기준입니다.`}
      </p>
      {summary.filter !== "all" && (
        <p data-testid="incident-summary-filtered">
          {`현재 필터 표시 대상: ${activeLabel} ${numbers.format(summary.filteredSites)}곳 · ${numbers.format(summary.filteredDevices)}대`}
        </p>
      )}
      <dl className="rm-incident-summary-groups">
        {incidentCauses.map(cause => {
          const group = summary.groups[cause];
          const label = incidentCauseLabels[cause];
          return (
            <div key={cause} className="rm-incident-summary-group" data-testid={`incident-summary-${cause}`}>
              <dt>{label}</dt>
              <dd>
                <p>
                  {`${label} · 영향 사업장 ${numbers.format(group.sites)}곳 · 영향 기기 ${numbers.format(group.devices)}대`}
                </p>
                {group.missingAffected > 0 && (
                  <p>
                    {`영향 기기 수 누락 ${numbers.format(group.missingAffected)}곳 · 합계는 확인된 값만 포함합니다.`}
                  </p>
                )}
                {cause === "collection-outage" ? (
                  <>
                    <p>확인 근거: 운영 담당자가 선언한 수집 장애 상태와 사업장 진단 응답</p>
                    {group.confirmedAt !== null && (
                      <p>
                        최근 확인 시각 <ConfirmedAt value={group.confirmedAt} />
                        {` · 기록 사업장 ${numbers.format(group.confirmedSites)}곳`}
                      </p>
                    )}
                    {group.unconfirmedSites > 0 && (
                      <p>
                        {`마지막 확인 시각 기록 없음 ${numbers.format(group.unconfirmedSites)}곳 · 정상 여부는 판단하지 않습니다.`}
                      </p>
                    )}
                    {group.sites === 0 && (
                      <p>수집 장애로 분류된 사업장 없음 · 정상 여부를 단정하지 않습니다.</p>
                    )}
                    <p>
                      다음 조치: 운영 담당자에게 수집 장애 선언 상태와 마지막 확인 시각을 확인한 뒤,
                      수집 복구 후 현재 목록을 다시 조회하세요. 원인 지표 회복과 연속 두 번의 정상 보고를
                      확인하기 전에는 해결로 표시하지 않습니다.
                    </p>
                  </>
                ) : (
                  <>
                    {group.missingDetails > 0 ? (
                      <p>
                        {`세부 수치 누락 ${numbers.format(group.missingDetails)}곳 · 누락값을 0으로 간주하지 않습니다.`}
                      </p>
                    ) : group.sites > 0 ? (
                      <p>
                        {`보고 지연 ${numbers.format(group.delayed ?? 0)}대 · 장기 미보고 ${numbers.format(group.longUnreported ?? 0)}대 · 최초 미보고 ${numbers.format(group.neverReported ?? 0)}대`}
                      </p>
                    ) : (
                      <p>보고 지연으로 분류된 사업장 없음 · 정상 여부는 개별 기기 보고 기록으로 확인하세요.</p>
                    )}
                    <p>확인 근거: 사업장 진단 응답의 개별 기기 보고 상태 분류 합계</p>
                    <p>
                      다음 조치: 개별 클라이언트의 마지막 보고 시각과 최근 보고 기록을 확인하고,
                      네트워크와 설치 상태를 점검한 뒤 다시 조회하세요. 보고가 이어져도 연속 두 번의
                      정상 보고를 확인하기 전에는 해결로 표시하지 않습니다.
                    </p>
                  </>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
