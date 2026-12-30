import { useId } from "react";
import {
  projectIncidentDelivery,
  type IncidentDeliveryInput,
} from "../../../management/incidentDelivery.ts";
import "./incidentDelivery.css";

const labels = {
  ko: {
    title: "장애 통지", cause: "장애 원인", state: "처리 상태", owner: "담당자",
    assigned: "배정됨", unassigned: "미배정", opened: "발생 시각",
    current: "최근 통지 결과", empty: "시도 기록 없음",
    recovery: "복구 근거", noRecovery: "복구 근거 기록 없음",
    recoveryKinds: {
      "device-streak": "기기 정상 보고 연속 확인",
      "monitor-streak": "운영 점검 연속 성공",
      confirmed: "복구 확인",
    },
    routes: { primary: "기본 경로", fallback: "예비 경로" },
    sources: {
      api: "관리 API 장애", database: "데이터베이스 장애", worker: "작업 처리기 장애",
      collector: "수집기 장애", relay: "중계 장애", device: "기기 보고 장애",
    },
    states: { open: "처리 대기", acknowledged: "확인됨", resolved: "해결됨" },
    results: { delivered: "전달됨", failed: "전달 실패", pending: "전달 대기", unknown: "결과 불명" },
    attempt: (number: string) => `${number}회차`,
  },
  en: {
    title: "Incident delivery", cause: "Cause", state: "Incident status", owner: "Owner",
    assigned: "Assigned", unassigned: "Unassigned", opened: "Opened at",
    current: "Latest delivery result", empty: "No attempts recorded",
    recovery: "Recovery evidence", noRecovery: "No recovery evidence recorded",
    recoveryKinds: {
      "device-streak": "Consecutive healthy device reports",
      "monitor-streak": "Consecutive successful operational checks",
      confirmed: "Recovery confirmed",
    },
    routes: { primary: "Primary route", fallback: "Backup route" },
    sources: {
      api: "Management API outage", database: "Database outage", worker: "Worker outage",
      collector: "Collector outage", relay: "Relay outage", device: "Device reporting incident",
    },
    states: { open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" },
    results: { delivered: "Delivered", failed: "Failed", pending: "Pending", unknown: "Unknown" },
    attempt: (number: string) => `Attempt ${number}`,
  },
} as const;

export function IncidentDelivery({ locale, ...input }: IncidentDeliveryInput & {
  readonly locale: "ko" | "en";
}) {
  const headingId = useId();
  const model = projectIncidentDelivery(input);
  if (!model) return null;

  const copy = labels[locale];
  const zone = locale === "ko" ? "KST" : "UTC";
  const language = locale === "ko" ? "ko-KR" : "en-US";
  const numbers = new Intl.NumberFormat(language);
  const dates = new Intl.DateTimeFormat(language, {
    timeZone: locale === "ko" ? "Asia/Seoul" : "UTC",
    dateStyle: "medium", timeStyle: "medium",
  });
  const time = (at: number) => (
    <time dateTime={new Date(at).toISOString()}>{dates.format(at)} ({zone})</time>
  );
  const { current, recovery } = model;

  return (
    <section className="rm-incident-delivery" lang={locale} aria-labelledby={headingId}>
      <h3 id={headingId}>{copy.title}</h3>
      <dl>
        <div><dt>{copy.cause}</dt><dd data-testid="incident-delivery-cause">{copy.sources[model.source]}</dd></div>
        <div><dt>{copy.state}</dt><dd data-testid="incident-delivery-state">{copy.states[model.state]}</dd></div>
        <div><dt>{copy.owner}</dt><dd data-testid="incident-delivery-owner">
          {model.assigned ? copy.assigned : copy.unassigned}
        </dd></div>
        <div><dt>{copy.opened}</dt><dd>{time(model.openedAt)}</dd></div>
        <div><dt>{copy.current}</dt><dd data-testid="incident-delivery-current">
          {current ? `${copy.routes[current.route]} · ${copy.results[current.status]}` : copy.empty}
        </dd></div>
        {model.state === "resolved" && <div>
          <dt>{copy.recovery}</dt>
          <dd data-testid="incident-delivery-recovery">
            {recovery ? <>{copy.recoveryKinds[recovery.kind]} · {time(recovery.checkedAt)}</> : copy.noRecovery}
          </dd>
        </div>}
      </dl>
      <div className="rm-incident-delivery-routes">
        {(["primary", "fallback"] as const).map(route => (
          <div key={route} data-testid={`incident-delivery-${route}`}>
            <h4>{copy.routes[route]}</h4>
            {model.routes[route].length === 0 ? <p>{copy.empty}</p> : (
              <ul>
                {model.routes[route].map(({ attempt, at, status }) => (
                  <li key={attempt}>
                    {copy.attempt(numbers.format(attempt))} · {copy.results[status]} · {time(at)}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
