import type { AssetRecord } from "./contracts.ts";
import { afterSnapshot } from "./assetEvidence.ts";
import { eventLabels } from "./assetEvidenceLabels.ts";

const lookupEventLabels = { ...eventLabels, registered: "등록", reactivated: "재등록" };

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

export function AssetEvidence({ record, asOf, lookup = false }: {
  readonly lookup?: boolean;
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

  const labels = lookup ? lookupEventLabels : eventLabels;
  const noReportLabel = !lookup ? "수신 기록 없음"
    : record.suspended ? "보고 수신 이력 없음" : "첫 보고 대기";
  return (
    <>
      <dt>마지막 등록 사건</dt>
      <dd>
        {labels[record.event]} · <EvidenceTime value={record.recordedAt} asOf={asOf} field="등록 사건 시각" />
      </dd>
      <dt>마지막 보고 수신</dt>
      <dd>
        {record.lastReportAt === null ? noReportLabel : (
          <EvidenceTime value={record.lastReportAt} asOf={asOf} field="보고 수신 시각" />
        )}
      </dd>
    </>
  );
}
