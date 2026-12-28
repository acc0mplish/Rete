import type { AssetRecord } from "./contracts.ts";
import { afterSnapshot } from "./assetEvidence.ts";
import { eventLabels } from "./assetEvidenceLabels.ts";

function EvidenceTime({ value, asOf, field }: {
  readonly value: string;
  readonly asOf: string;
  readonly field: string;
}) {
  return (
    <>
      <time dateTime={value}>{value.replace("T", " ").replace("Z", " UTC")}</time>
      {afterSnapshot(value, asOf) && (
        <p className="org-notice org-notice--warn">{field}이 조회 기준 시각보다 늦습니다.</p>
      )}
    </>
  );
}

export function AssetEvidence({ record, asOf }: {
  readonly record: AssetRecord | null;
  readonly asOf: string;
}) {
  if (record?.kind === "retired") {
    return (
      <>
        <dt>퇴역 시각</dt>
        <dd><EvidenceTime value={record.retiredAt} asOf={asOf} field="퇴역 시각" /></dd>
      </>
    );
  }
  if (record?.kind !== "active") return null;

  return (
    <>
      <dt>마지막 등록 사건</dt>
      <dd>
        {eventLabels[record.event]} · <EvidenceTime value={record.recordedAt} asOf={asOf} field="등록 사건 시각" />
      </dd>
      <dt>마지막 보고 수신</dt>
      <dd>
        {record.lastReportAt === null ? "수신 기록 없음" : (
          <EvidenceTime value={record.lastReportAt} asOf={asOf} field="보고 수신 시각" />
        )}
      </dd>
    </>
  );
}
