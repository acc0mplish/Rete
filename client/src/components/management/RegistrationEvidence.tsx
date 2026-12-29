import { useId } from "react";
import type { DeviceRecord } from "./contracts.ts";
import { enrollmentEventLabels } from "./GenerationComparison.tsx";
import { registrationEvidence } from "./registrationEvidence.ts";

const labels = {
  waiting: "첫 보고 대기",
  missing: "수신 근거 부족",
  mismatch: "대조 불가",
  aligned: "수신 기록 일치",
};

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  hourCycle: "h23",
  timeZone: "Asia/Seoul",
});

export function RegistrationEvidence({ device }: { device: DeviceRecord }) {
  const headingId = useId();
  const status = registrationEvidence(device);
  if (status === null) return null;

  const event = device.enrollment?.events[0];
  const first = device.firstReceipt;
  const reports = device.recentReports;
  const latest = reports?.[0];

  return (
    <section className="mgmt-detail__section" data-testid="registration-evidence" aria-labelledby={headingId}>
      <h3 id={headingId}>변경 후 보고 대조</h3>
      <p>{labels[status]}</p>
      {status === "aligned" && event && first && reports && latest && (
        <dl className="mgmt-detail__fields">
          <dt>최근 등록 변경</dt>
          <dd>{enrollmentEventLabels[event.kind]}</dd>
          <dt>변경 시각</dt>
          <dd><time dateTime={event.recordedAt}>{timestampFormat.format(Date.parse(event.recordedAt))} KST</time></dd>
          <dt>등록 세대</dt>
          <dd>{event.generation}세대</dd>
          <dt>첫 수신 순번 → 최신 보고 순번</dt>
          <dd>{first.sequence} → {latest.sequence}</dd>
          <dt>최근 보고 {reports.length}건</dt>
          <dd data-testid="registration-history-range">
            {reports.some((report) => report.sequence === first.sequence)
              ? "첫 수신 기록 포함"
              : "첫 수신 순번 없음"}
          </dd>
        </dl>
      )}
      <p className="mgmt-detail__muted">
        서버 수신 기록을 대조한 결과입니다. 현재 조직 신뢰 상태, 중계 지문, 인증서 폐기 여부, 교체 완료 여부는 이 기록으로 확인할 수 없습니다.
      </p>
    </section>
  );
}
