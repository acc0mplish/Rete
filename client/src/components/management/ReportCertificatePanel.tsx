import { useId } from "react";
import { validTimestamp } from "../../../management/groupHealth.ts";
import type { RecentReport, ReportCertificate } from "./contracts.ts";
import { reportCertificateState } from "./reportCertificateState.ts";
import "./reportCertificate.css";

const stateLabels = {
  expired: "만료",
  soon: "30일 이내 만료 예정",
  later: "30일 초과",
  unknown: "시간 확인 필요",
};

const timestamps = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "medium",
  timeStyle: "medium",
  timeZone: "Asia/Seoul",
});

function KstTimestamp({ value }: { readonly value: string }) {
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== value) return <>시간 확인 필요</>;
  return <time dateTime={value}>{timestamps.format(instant)} KST</time>;
}

export function ReportCertificatePanel({ certificate, generation, latest, lastReportAt }: {
  readonly certificate: ReportCertificate | null;
  readonly generation?: number;
  readonly latest?: RecentReport;
  readonly lastReportAt?: string | null;
}) {
  const headingId = useId();
  const binding = certificate !== null && generation !== undefined && latest !== undefined
    && Number.isSafeInteger(generation) && generation > 0
    && Number.isSafeInteger(latest.sequence) && latest.sequence > 0
    && validTimestamp(certificate.receivedAt)
    && certificate.receivedAt === latest.receivedAt && certificate.receivedAt === lastReportAt
    ? `${generation}세대 · 순번 ${latest.sequence}` : "대조 불가";

  return (
    <section className="rm-report-certificate" data-testid="report-certificate" aria-labelledby={headingId}>
      <h3 id={headingId}>마지막 보고 인증서</h3>
      <p>마지막으로 수락된 보고에서 사용한 기기 인증서 기록입니다. 관리자 인증서와 중계 지문은 별개입니다. 현재 설치·신뢰·폐기 상태는 이 기록으로 확인할 수 없습니다.</p>
      {certificate === null ? <p>미수집</p> : (
        <dl>
          <dt>등록 세대 · 보고 순번</dt>
          <dd data-testid="report-certificate-binding">{binding}</dd>
          <dt>상세 조회 시각 기준 만료 상태</dt>
          <dd>{stateLabels[reportCertificateState(certificate)]}</dd>
          <dt>인증서 만료 시각</dt>
          <dd><KstTimestamp value={certificate.expiresAt} /></dd>
          <dt>보고 수신 시각</dt>
          <dd><KstTimestamp value={certificate.receivedAt} /></dd>
          <dt>상세 조회 시각</dt>
          <dd><KstTimestamp value={certificate.asOf} /></dd>
        </dl>
      )}
    </section>
  );
}
