import { validReportWatchOperationId } from "../../../management/reportWatch.ts";
import type { BatchDeviceDetail, BatchWatchItem, BatchWatchPage, DeviceId } from "./contracts.ts";
import { followUpCounts } from "./followUpStatus.ts";

type WatchState = BatchWatchItem["state"];
type WatchGroup = "excluded" | "waiting" | "received" | "unfinished";
type ImpactPair = { state: WatchState; status: BatchDeviceDetail["status"]; count: number };

const groups = {
  busy: "excluded",
  suspended: "excluded",
  waiting: "waiting",
  received: "received",
  expired: "unfinished",
  interrupted: "unfinished",
  cancelled: "unfinished",
} satisfies Record<WatchState, WatchGroup>;

const advice = {
  busy: "이미 진행 중인 확인 작업을 검토하세요.",
  suspended: "관리 보고가 정지된 사유를 확인하세요.",
  waiting: "기존 확인 작업을 다시 조회하세요.",
  received: "정기 보고 수신을 확인했습니다.",
  expired: "기기의 최근 보고와 연결 상태를 확인하세요.",
  interrupted: "기기의 등록 세대와 관리 보고 정지 여부를 확인하세요.",
  cancelled: "확인 작업의 취소 이력을 확인하세요.",
} satisfies Record<WatchState, string>;

export function watchGroup(state: WatchState): WatchGroup {
  return groups[state];
}

export function watchAdvice(state: WatchState): string {
  return advice[state];
}

export function batchImpact(page: BatchWatchPage): readonly ImpactPair[] | null {
  const { attempts, followUp, items } = page;
  if (attempts !== undefined || !followUp || !followUpCounts(page)) return null;

  const pairs = new Map<string, ImpactPair>();
  for (const [index, { state }] of items.entries()) {
    const { status } = followUp[index];
    const key = `${state}:${status}`;
    const pair = pairs.get(key);
    if (pair) {
      pair.count += 1;
    } else {
      pairs.set(key, { state, status, count: 1 });
    }
  }
  return [...pairs.values()];
}

export function manualAttemptIds(rows: NonNullable<BatchWatchPage["attempts"]>): ReadonlySet<DeviceId> {
  const ids = new Set<DeviceId>();
  for (const { id, watchId, attempts } of rows) {
    if (!validReportWatchOperationId(watchId)) continue;
    const latest = attempts.at(-1);
    if (latest?.state === "checking" || (latest?.attempt === 3 && latest.state === "expired")) {
      ids.add(id);
    }
  }
  return ids;
}

export function filterWatchItems(
  items: readonly BatchWatchItem[],
  state: WatchState | "all",
  query: string,
  attentionOnly: boolean,
  followUp?: ReadonlyMap<DeviceId, Pick<BatchDeviceDetail, "status">>,
  manual?: ReadonlySet<DeviceId>,
): BatchWatchItem[] {
  const search = query.trim().toLowerCase();
  return items.filter(item => {
    if (state !== "all" && item.state !== state) return false;
    const group = watchGroup(item.state);
    const current = followUp?.get(item.id);
    if (attentionOnly && group !== "excluded" && group !== "unfinished"
      && (!current || current.status === "normal") && !manual?.has(item.id)) return false;
    return !search
      || item.id.toLowerCase().includes(search)
      || (item.watchId?.toLowerCase().includes(search) ?? false);
  });
}
