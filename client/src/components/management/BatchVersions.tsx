import { OS_LABELS } from "./contracts.ts";
import type { BatchWatchItem, BatchWatchPage } from "./contracts.ts";
import { batchBuildRelation } from "./batchBuildRelation.ts";
import { batchVersionLabel } from "./batchVersionLabel.ts";
import { watchTime } from "./WatchAttempts.tsx";
import "./batchVersions.css";

type VersionRows = NonNullable<BatchWatchPage["versions"]>;

export function BatchVersionRow({ item, row }: {
  readonly item: BatchWatchItem;
  readonly row: VersionRows[number];
}) {
  const { baselineSequence, baseline, latest } = row;
  return <div className="rm-batch-version" data-testid="batch-version-row">
    <dl>
      <dt>보고 버전 대조 결과</dt><dd>{batchVersionLabel(row)}</dd>
      <dt>원작업 수신과 최신 보고 관계</dt><dd>{batchBuildRelation(item, latest?.sequence ?? null)}</dd>
      <dt>시작 기준 순번</dt><dd>{baselineSequence ?? "—"}</dd>
      {baseline ? <>
        <dt>기준 보고 버전</dt><dd>{baseline.version}</dd>
        <dt>기준 보고 OS</dt><dd>{OS_LABELS[baseline.os]}</dd>
        <dt>기준 보고 수락 시각</dt><dd>{watchTime(baseline.receivedAt)}</dd>
      </> : <>
        <dt>기준 보고 근거</dt><dd>확인 가능한 기준 보고 없음</dd>
      </>}
      {latest ? <>
        <dt>최신 보고 순번</dt><dd>{latest.sequence}</dd>
        <dt>최신 보고 버전</dt><dd>{latest.version}</dd>
        <dt>최신 보고 OS</dt><dd>{OS_LABELS[latest.os]}</dd>
        <dt>최신 보고 수락 시각</dt><dd>{watchTime(latest.receivedAt)}</dd>
      </> : <>
        <dt>최신 보고 근거</dt><dd>확인 가능한 최신 보고 없음</dd>
      </>}
    </dl>
  </div>;
}

export function BatchVersionSummary({ rows }: { readonly rows: VersionRows }) {
  let changed = 0;
  let unchanged = 0;
  for (const { baseline, latest } of rows) {
    if (!baseline || !latest || latest.sequence <= baseline.sequence || latest.os !== baseline.os) continue;
    if (latest.version === baseline.version) unchanged++;
    else changed++;
  }
  return <div data-testid="batch-version-summary">
    <dl>
      <dt>전체 버전 변경</dt><dd>{changed}대</dd>
      <dt>전체 버전 동일</dt><dd>{unchanged}대</dd>
      <dt>전체 비교 불가</dt><dd>{rows.length - changed - unchanged}대</dd>
    </dl>
    <p>같은 OS에서 새로 수락된 보고의 버전 문자열을 대조합니다. 이 결과로 설치 성공 여부를 판단할 수 없습니다.</p>
  </div>;
}
