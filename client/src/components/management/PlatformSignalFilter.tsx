import { useId } from "react";
import type { BulkPreflightItem } from "./contracts.ts";
import { platformSignals, platformSignalsFor, type PlatformSignal } from "./platformSignals.ts";

const SIGNAL_LABELS = {
  userInstall: "윈도우 사용자별 설치",
  service: "윈도우 서비스 중지 또는 없음",
  tray: "윈도우 트레이 중지",
  signedOut: "윈도우 로그아웃",
  portalCapture: "Wayland 화면 캡처 승인 대기",
  portalInput: "Wayland 입력 승인 대기",
  blocked: "리눅스 화면 캡처 또는 입력 차단",
  headless: "리눅스 헤드리스",
} satisfies Record<PlatformSignal, string>;

type Filter = PlatformSignal | "all";

export function PlatformSignalFilter({ items, value, onChange }: {
  items: readonly BulkPreflightItem[];
  value: Filter;
  onChange: (value: Filter) => void;
}) {
  const hintId = useId();
  const counts = new Map<PlatformSignal, number>();
  for (const item of items) {
    for (const signal of platformSignalsFor(item)) {
      counts.set(signal, (counts.get(signal) ?? 0) + 1);
    }
  }

  return <>
    <label>플랫폼 점검 필터
      <select data-testid="bulk-preflight-signal" value={value} aria-describedby={hintId}
        onChange={event => onChange(event.currentTarget.value as Filter)}>
        <option value="all">전체 ({items.length}대)</option>
        {platformSignals.map(signal => (
          <option key={signal} value={signal}>{SIGNAL_LABELS[signal]} ({counts.get(signal) ?? 0}대)</option>
        ))}
      </select>
    </label>
    <p id={hintId}>전체 조회 결과 기준으로 한 기기를 여러 항목에 집계할 수 있습니다. 사용자별 설치는 서비스 장애가 아니며, 포털 승인 대기와 중계 연결 문제는 별개입니다.</p>
  </>;
}
