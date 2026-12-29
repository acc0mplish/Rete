import { useId, useState } from "react";
import { compareJournal, type JournalFields, type JournalRecovery, type JournalTarget } from "./journalComparison.ts";
import "./journalComparison.css";

type FormFields = JournalFields & JournalRecovery;

const emptyFields: FormFields = {
  id: "", generation: "", operationId: "", attempt: "", sequence: "", phase: "",
  state: "", localSequence: "",
};

const inputs = [
  { name: "id", label: "기기 ID", limit: 64, inputMode: "text" },
  { name: "generation", label: "등록 세대", limit: 16, inputMode: "numeric" },
  { name: "operationId", label: "작업 ID", limit: 36, inputMode: "text" },
  { name: "attempt", label: "시도 번호", limit: 1, inputMode: "numeric" },
  { name: "sequence", label: "예정 보고 순번", limit: 16, inputMode: "numeric" },
] as const;

type Result = ReturnType<typeof compareJournal>;

const explanations: Record<Result, string> = {
  invalid: "입력 형식이 올바르지 않습니다. 현장 저널의 항목과 현장 점검 명령 결과를 확인하세요.",
  device: "현장 저널의 기기 ID가 조회한 기기와 다릅니다.",
  generation: "현장 저널의 등록 세대가 현재 등록 세대와 다릅니다.",
  operation: "현장 저널의 작업 ID가 조회한 작업과 다릅니다.",
  attempt: "현장 저널의 시도 번호에 해당하는 서버 기록을 하나로 확인할 수 없습니다.",
  sequence: "현장 저널의 보고 순번이 해당 시도의 예정 보고 순번과 다릅니다.",
  checking: "현장 점검 결과가 확인 중입니다. 작업을 다시 실행하지 말고 현장에서 상태를 확인하세요.",
  inconsistent: "현장 점검 결과가 예정 보고 순번 또는 저널 단계와 일치하지 않습니다. 작업을 다시 실행하지 말고 현장에서 확인하세요.",
  received: "동일 순번의 일반 보고 수락만 확인됩니다. 작업 완료 여부는 이 대조로 확인할 수 없습니다.",
  unconfirmed: "식별 항목은 일치하지만 동일 순번의 보고 수락은 확인되지 않았습니다.",
};

export function JournalComparison(props: JournalTarget) {
  const key = JSON.stringify([
    props.id, props.generation, props.operationId,
    props.attempts.map(({ attempt, sequence, state, claimedAt, startedAt, expiresAt }) =>
      [attempt, sequence, state, claimedAt, startedAt, expiresAt]),
  ]);
  return <JournalComparisonFields key={key} target={props} />;
}

function JournalComparisonFields({ target }: { target: JournalTarget }) {
  const fieldId = useId();
  const [fields, setFields] = useState<FormFields>(emptyFields);
  const [result, setResult] = useState<Result | null>(null);

  function edit(name: keyof FormFields, value: string) {
    setFields(previous => ({ ...previous, [name]: value }));
    setResult(null);
  }

  function reset() {
    setFields(emptyFields);
    setResult(null);
  }

  function compare() {
    const tooLong = inputs.some(({ name, limit }) => fields[name].length > limit);
    const { state, localSequence, ...journal } = fields;
    const recovery = state === "" && localSequence === "" ? undefined : { state, localSequence };
    setResult(tooLong ? "invalid" : recovery === undefined
      ? compareJournal(target, journal)
      : compareJournal(target, journal, recovery));
  }

  return <details className="rm-journal-comparison" data-testid="journal-comparison"
    onToggle={event => { if (!event.currentTarget.open) reset(); }}>
    <summary>현장 저널 대조</summary>
    <p>아래 항목만 직접 입력하세요. 저널 원문과 인증정보는 입력하지 마세요. 입력값은 서버로 전송하거나 저장하지 않습니다.</p>
    <p>조회 시점의 참고 자료입니다. 결과가 불명확하면 작업을 다시 실행하지 마세요.</p>
    {inputs.map(({ name, label, inputMode }) => <label key={name} htmlFor={`${fieldId}-${name}`}>
      {label}
      <input id={`${fieldId}-${name}`} data-testid={`journal-${name}`} type="text"
        inputMode={inputMode} autoComplete="off" spellCheck={false} value={fields[name]}
        onChange={event => edit(name, event.currentTarget.value)} />
    </label>)}
    <label htmlFor={`${fieldId}-phase`}>
      현장 저널 단계
      <select id={`${fieldId}-phase`} data-testid="journal-phase" autoComplete="off"
        value={fields.phase} onChange={event => edit("phase", event.currentTarget.value)}>
        <option value="">단계 선택</option>
        <option value="starting">starting</option>
        <option value="sending">sending</option>
        <option value="accepted">accepted</option>
      </select>
    </label>
    <p>현장 점검 명령 결과를 대조하려면 상태와 로컬 보고 순번을 모두 입력하세요.</p>
    <label htmlFor={`${fieldId}-state`}>
      현장 점검 상태 (선택)
      <select id={`${fieldId}-state`} data-testid="journal-state" autoComplete="off"
        value={fields.state} onChange={event => edit("state", event.currentTarget.value)}>
        <option value="">상태 선택</option>
        <option value="recorded">recorded</option>
        <option value="checking">checking</option>
      </select>
    </label>
    <label htmlFor={`${fieldId}-local-sequence`}>
      로컬 보고 순번 (선택)
      <input id={`${fieldId}-local-sequence`} data-testid="journal-local-sequence" type="text"
        inputMode="numeric" autoComplete="off" spellCheck={false} value={fields.localSequence}
        onChange={event => edit("localSequence", event.currentTarget.value)} />
    </label>
    <div>
      <button type="button" data-testid="journal-compare" onClick={compare}>대조</button>
      <button type="button" data-testid="journal-reset" onClick={reset}>초기화</button>
    </div>
    {result !== null && <p role="status" data-testid="journal-result" data-result={result}>
      {explanations[result]}
    </p>}
  </details>;
}
