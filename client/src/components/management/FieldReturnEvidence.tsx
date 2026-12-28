import { useId } from "react";
import type { FieldReturn } from "./contracts.ts";
import { fieldReturnLabel } from "./fieldReturnLabel.ts";
import "./fieldReturn.css";

const timestampFormat = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
  timeZone: "Asia/Seoul",
});

function Timestamp({ value }: { value: string }) {
  return <time dateTime={value}>{timestampFormat.format(new Date(value))} KST</time>;
}

export function FieldReturnEvidence({ evidence }: { evidence: FieldReturn }) {
  const headingId = useId();
  const { requestedAt, confirmedAt, resumedAt, firstReport } = evidence;

  return (
    <section className="mgmt-detail__section rm-field-return" data-testid="field-return" aria-labelledby={headingId}>
      <h3 id={headingId}>{fieldReturnLabel(firstReport !== null)}</h3>
      <dl>
        <dt>현장 회수 대기 기록</dt><dd><Timestamp value={requestedAt} /></dd>
        <dt>실물 회수 확인</dt>
        <dd>{confirmedAt === null ? "확인 기록 없음" : <Timestamp value={confirmedAt} />}</dd>
        <dt>관리 보고 재개</dt><dd><Timestamp value={resumedAt} /></dd>
        {firstReport === null ? (
          <><dt>재개 후 첫 보고</dt><dd>아직 수신되지 않음</dd></>
        ) : (
          <>
            <dt>첫 보고 순번</dt><dd>{firstReport.sequence}</dd>
            <dt>첫 보고 서버 수신 시각</dt><dd><Timestamp value={firstReport.receivedAt} /></dd>
          </>
        )}
      </dl>
      <p className="mgmt-detail__muted">이 기록은 실물 인계나 기기의 현재 정상 상태를 보증하지 않습니다.</p>
    </section>
  );
}
