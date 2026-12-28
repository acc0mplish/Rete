import type { OnboardingException, OnboardingItem, OnboardingPage } from "./contracts.ts";
import { exceptionCount } from "./exceptionCount.ts";
import { exceptionReasons, exceptionRetries } from "./exceptionLabels.ts";
import "./exceptionQueue.css";

const EXCEPTION_LABELS = {
  all: "전체",
  none: "미설정",
  blocked: exceptionRetries.blocked,
  ready: exceptionRetries.ready,
  scheduled: "예정",
  mine: "내 담당",
} satisfies Record<OnboardingException, string>;

const OWNERSHIP_LABELS = {
  "": "전체 담당",
  mine: "내 담당",
  others: "다른 담당자",
} satisfies Record<NonNullable<OnboardingPage["ownership"]> | "", string>;

export function OnboardingOwnershipSelect({ value, onChange }: {
  readonly value: keyof typeof OWNERSHIP_LABELS;
  readonly onChange: (value: keyof typeof OWNERSHIP_LABELS) => void;
}) {
  return (
    <label>
      등록 예외 담당
      <select value={value} data-testid="onboarding-ownership" onChange={event => {
        const value = event.currentTarget.value;
        onChange(value === "mine" || value === "others" ? value : "");
      }}>
        {Object.entries(OWNERSHIP_LABELS).map(([option, label]) =>
          <option key={option} value={option}>{label}</option>)}
      </select>
    </label>
  );
}

export function OnboardingExceptionSelect({ value, onChange }: {
  readonly value: OnboardingException | "";
  readonly onChange: (value: OnboardingException | "") => void;
}) {
  const options = Object.keys(EXCEPTION_LABELS) as OnboardingException[];
  return (
    <label>
      등록 예외
      <select value={value} data-testid="onboarding-exception" onChange={event => {
        const value = event.currentTarget.value;
        onChange(options.find(option => option === value) ?? "");
      }}>
        <option value="">선택 안 함</option>
        {options.map(option => <option key={option} value={option}>{EXCEPTION_LABELS[option]}</option>)}
      </select>
    </label>
  );
}

export function OnboardingReasonSelect({ value, onChange }: {
  readonly value: keyof typeof exceptionReasons | "";
  readonly onChange: (value: keyof typeof exceptionReasons | "") => void;
}) {
  const options = Object.keys(exceptionReasons) as (keyof typeof exceptionReasons)[];
  return (
    <label>
      등록 예외 사유
      <select value={value} data-testid="onboarding-reason" onChange={event => {
        const value = event.currentTarget.value;
        onChange(options.find(option => option === value) ?? "");
      }}>
        <option value="">전체 사유</option>
        {options.map(option => <option key={option} value={option}>{exceptionReasons[option]}</option>)}
      </select>
    </label>
  );
}

export function OnboardingExceptionCounts({ counts, reason, ownership }: {
  readonly counts: NonNullable<OnboardingPage["exceptionCounts"]>;
  readonly reason?: keyof typeof exceptionReasons;
  readonly ownership?: NonNullable<OnboardingPage["ownership"]>;
}) {
  const active = counts.blocked + counts.ready + counts.scheduled;
  const categories = ["none", "blocked", "ready", "scheduled", "mine"] as const;
  return (
    <div className="rm-exception-queue" data-testid="onboarding-exception-counts">
      <p>조회 당시 {reason !== undefined && `${exceptionReasons[reason]} 사유 적용 후 · `}
        {ownership !== undefined && `${OWNERSHIP_LABELS[ownership]} 적용 후 · `}
        등록 예외 필터 적용 전 전체 {active + counts.none}대 · {exceptionCount(active)}</p>
      <dl className="rm-exception-queue">
        {categories.map(category => (
          <div key={category}>
            <dt>{EXCEPTION_LABELS[category]}</dt>
            <dd>{counts[category]}대</dd>
          </div>
        ))}
      </dl>
      <p>상세에서 저장한 뒤 목록을 갱신하려면 적용을 다시 눌러 주세요.</p>
    </div>
  );
}

export function OnboardingExceptionRow({ exception }: {
  readonly exception: Exclude<OnboardingItem["exception"], undefined>;
}) {
  return (
    <div className="rm-exception-queue" data-testid="onboarding-exception-row">
      {exception === null ? "조회 당시 등록 예외 · 미설정" : (
        <dl className="rm-exception-queue">
          <div><dt>조회 당시 사유</dt><dd>{exceptionReasons[exception.reason]}</dd></div>
          <div><dt>상태</dt><dd>{exceptionRetries[exception.retry]}</dd></div>
          <div><dt>담당자</dt><dd>{exception.ownerId}{exception.mine && " · 내 담당"}</dd></div>
        </dl>
      )}
    </div>
  );
}
