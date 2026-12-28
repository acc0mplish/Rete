import { OS_LABELS } from "./contracts.ts";
import type { BatchWatchItem, BatchWatchPage, DesktopBuild, DeviceId } from "./contracts.ts";
import { batchBuildRelation } from "./batchBuildRelation.ts";
import "./batchBuilds.css";

type FollowUpRow = NonNullable<BatchWatchPage["followUp"]>[number];

export function BatchBuildRow({ item, row, build }: {
  readonly item: BatchWatchItem;
  readonly row: FollowUpRow;
  readonly build: DesktopBuild | null;
}) {
  return <div className="rm-batch-build" data-testid="batch-build-row">
    <dl>
      <dt>원작업 수신과 최신 보고 관계</dt><dd>{batchBuildRelation(item, row.lastSequence)}</dd>
      {build ? <>
        <dt>최신 빌드 버전</dt><dd>{build.version}</dd>
        <dt>대상 OS</dt><dd>{OS_LABELS[build.os]}</dd>
        <dt>빌드 프로필</dt><dd>{build.profile}</dd>
        <dt>터미널 제외</dt><dd>{build.terminalExcluded ? "설정됨" : "설정 안 됨"}</dd>
        <dt>마이크 제외</dt><dd>{build.microphoneExcluded ? "설정됨" : "설정 안 됨"}</dd>
      </> : <>
        <dt>빌드 근거</dt><dd>미확인 (미수집 또는 미제공)</dd>
      </>}
    </dl>
  </div>;
}

export function BatchBuildSummary({ items, rows, builds }: {
  readonly items: BatchWatchPage["items"];
  readonly rows: ReadonlyMap<DeviceId, FollowUpRow>;
  readonly builds: ReadonlyMap<DeviceId, DesktopBuild | null>;
}) {
  let present = 0;
  let sameSequence = 0;
  for (const item of items) {
    if (!builds.get(item.id)) continue;
    present++;
    if (item.state === "received" && item.sequence !== null && item.sequence === rows.get(item.id)?.lastSequence) {
      sameSequence++;
    }
  }
  return <div data-testid="batch-build-summary">
    <dl>
      <dt>전체 빌드 근거 있음</dt><dd>{present}대</dd>
      <dt>전체 빌드 근거 없음</dt><dd>{items.length - present}대</dd>
      <dt>원작업 동일 순번의 빌드 근거</dt><dd>{sameSequence}대</dd>
    </dl>
    <p>최신 빌드 근거는 설치 성공이나 원작업 당시 빌드를 보장하지 않습니다.</p>
  </div>;
}
