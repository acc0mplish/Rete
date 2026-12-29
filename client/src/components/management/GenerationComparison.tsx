import { useId, useState } from "react";
import type { EnrollmentEvent } from "./contracts.ts";
import { generationOptions } from "./generationOptions.ts";
import "./generationComparison.css";

export const enrollmentEventLabels: Record<EnrollmentEvent["kind"], string> = {
  registered: "최초 등록",
  moved: "사업장 이동",
  replaced: "세대 교체",
  retired: "퇴역",
  reactivated: "재편입",
  baseline: "기존 등록 확인",
};

const formatTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Asia/Seoul",
});

const retiredTime = new Intl.DateTimeFormat("ko-KR", {
  dateStyle: "short", timeStyle: "medium", timeZone: "Etc/GMT-9",
});

export function EnrollmentTime({ value, retired }: { value: string; retired: boolean }) {
  const timestamp = Date.parse(value);
  const formatter = retired ? retiredTime : formatTime;
  return <time dateTime={value}>{Number.isFinite(timestamp) ? formatter.format(timestamp) : value}</time>;
}

function GenerationRecord({ label, event, retired }: {
  label: string;
  event?: EnrollmentEvent;
  retired: boolean;
}) {
  if (!event) {
    return (
      <div className="generation-comparison__record">
        <strong>{label}</strong>
        <p>표시된 기록에서 미확인</p>
      </div>
    );
  }

  return (
    <div className="generation-comparison__record">
      <strong>{label}</strong>
      <dl>
        <dt>기록 종류</dt>
        <dd>{enrollmentEventLabels[event.kind]}</dd>
        <dt>등록 세대</dt>
        <dd>{event.generation}</dd>
        <dt>사업장 ID</dt>
        <dd>{event.siteId}</dd>
        <dt>기록 시각 (KST)</dt>
        <dd><EnrollmentTime value={event.recordedAt} retired={retired} /></dd>
      </dl>
    </div>
  );
}

export function GenerationComparison({ generation, events, retired = false }: {
  generation: number;
  events: readonly EnrollmentEvent[];
  retired?: boolean;
}) {
  const headingId = useId();
  const selectId = `${headingId}-select`;
  const [selection, setSelection] = useState<{
    generation: number;
    events: readonly EnrollmentEvent[];
    retired: boolean;
    value: string;
  } | null>(null);
  const options = generationOptions(generation, events);
  let previous: EnrollmentEvent | undefined = options[0];
  if (selection) {
    if (selection.generation === generation && selection.events === events && selection.retired === retired) {
      previous = options.find(event => String(event.generation) === selection.value) ?? previous;
    } else {
      setSelection(null);
    }
  }

  const reference = events.find(event => event.generation === generation);
  const transition = events.find(event =>
    event.generation === generation && (event.kind === "replaced" || event.kind === "reactivated")
  );
  let previousTimestamp = Infinity;
  let timestampsOutOfOrder = false;
  for (const event of events) {
    const timestamp = Date.parse(event.recordedAt);
    if (Number.isFinite(timestamp)) {
      timestampsOutOfOrder ||= timestamp > previousTimestamp;
      previousTimestamp = timestamp;
    }
  }

  return (
    <section className="generation-comparison" data-testid="generation-comparison" aria-labelledby={headingId}>
      <h3 id={headingId}>등록 세대 대조</h3>
      {options.length >= 2 && previous && (
        <div className="generation-comparison__field">
          <label htmlFor={selectId}>비교할 이전 세대</label>
          <select
            id={selectId}
            data-testid="generation-select"
            value={String(previous.generation)}
            onChange={event => setSelection({ generation, events, retired, value: event.currentTarget.value })}
          >
            {options.map(event => (
              <option key={event.generation} value={String(event.generation)}>{event.generation}세대</option>
            ))}
          </select>
        </div>
      )}
      <div className="generation-comparison__records">
        <GenerationRecord retired={retired} label={`${retired ? "퇴역 당시" : "현재"} 세대 (${generation})`} event={reference} />
        <GenerationRecord retired={retired} label="조회 가능한 이전 세대" event={previous} />
      </div>
      {transition && (
        <p>
          등록 변경 근거: {enrollmentEventLabels[transition.kind]}{" "}
          <EnrollmentTime value={transition.recordedAt} retired={retired} /> (KST).
          {" "}등록 기록만으로 이전 키 폐기나 현장 회수를 확인할 수 없습니다.
        </p>
      )}
      {timestampsOutOfOrder && (
        <p>기록 시각이 순서와 다릅니다. 서버에 저장된 순서로 표시합니다.</p>
      )}
      <p>
        조회 권한이 있는 사업장의 최근 기록 최대 20건에서 각 세대의 최신 기록을 표시합니다.
        이 범위로 세대의 연속성이나 실제 변경 시각을 알 수 없습니다. 이전 기록이 표시되지 않아도 이전 세대가 있을 수 있습니다.
      </p>
    </section>
  );
}
