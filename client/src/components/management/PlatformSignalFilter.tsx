import { useId } from "react";
import type { BulkPreflightItem } from "./contracts.ts";
import { hasUnknownPlatformSignal, platformSignals, platformSignalsFor, type PlatformSignal } from "./platformSignals.ts";

export const SIGNAL_LABELS = {
  userInstall: "윈도우 사용자별 설치",
  service: "윈도우 서비스 중지 또는 없음",
  tray: "윈도우 트레이 중지",
  signedOut: "윈도우 로그아웃",
  portalCapture: "Wayland 화면 캡처 승인 대기",
  portalInput: "Wayland 입력 승인 대기",
  blocked: "리눅스 화면 캡처 또는 입력 차단",
  headless: "리눅스 헤드리스",
  macScreenDenied: "macOS 화면 기록 허용 안 됨",
  macScreenRestart: "macOS 화면 기록 재실행 필요",
  macScreenUnknown: "macOS 화면 기록 미확인",
  macInputDenied: "macOS 입력 제어 허용 안 됨",
  macInputRestart: "macOS 입력 제어 재실행 필요",
  macInputUnknown: "macOS 입력 제어 미확인",
  winInstallUnknown: "윈도우 설치 범위 미확인",
  winServiceUnknown: "윈도우 서비스 미확인",
  winTrayUnknown: "윈도우 트레이 미확인",
  winSessionUnknown: "윈도우 로그인 세션 미확인",
  linuxSessionUnknown: "리눅스 그래픽 세션 미확인",
  linuxCaptureUnknown: "리눅스 화면 캡처 미확인",
  linuxInputUnknown: "리눅스 입력 미확인",
} satisfies Record<PlatformSignal, string>;

type Filter = PlatformSignal | "all";

export function PlatformSignalFilter({ items, value, onChange }: {
  items: readonly BulkPreflightItem[];
  value: Filter;
  onChange: (value: Filter) => void;
}) {
  const hintId = useId();
  const counts = new Map<PlatformSignal, number>();
  let unknownCount = 0;
  for (const item of items) {
    if (hasUnknownPlatformSignal(item)) unknownCount += 1;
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
    <p id={hintId}>
      전체 조회 결과 기준으로 한 기기를 여러 항목에 집계할 수 있습니다. 사용자별 설치는 서비스 장애가 아니며, 포털 승인 대기와 중계 연결 문제는 별개입니다.
      {" "}macOS의 ‘재실행 필요’는 보고 시점의 상태이며 현재 권한이나 실제 동작을 보장하지 않습니다.
      {" "}미확인 항목은 기기가 보고했지만 확인하지 못한 상태입니다. 보고가 없는 기기는 미확인 대수에서 제외하며, 미확인만으로 장애나 권한 거부를 단정할 수 없습니다.
    </p>
    <p data-testid="bulk-preflight-unknown-summary">플랫폼 항목 미확인 {unknownCount}대</p>
  </>;
}
