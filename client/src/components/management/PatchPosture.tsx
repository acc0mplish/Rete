import { useId, useLayoutEffect, useRef, useState } from "react";
import {
  parsePatchPosture, patchSelectionKey,
  type PatchPostureResult, type PatchSelection, type ReadPatchPosture,
} from "../../../management/patchPosture.ts";
import "./patchPosture.css";

const messages = {
  ko: {
    title: "패치 준수", read: "다시 확인", idle: "현재 기준으로 패치 준수를 확인하세요.",
    loading: "확인 중입니다.", error: "패치 준수를 불러오지 못했습니다.",
    product: "제품", device: "기기", version: "보고된 버전", failure: "실패 근거",
    recheck: "재확인", reboot: "재부팅", activity: "사용자 활동",
    compliant: "준수", noncompliant: "미준수", unknown: "미확인", none: "없음",
    required: "필요", deferred: "보류", active: "활동 중", inactive: "유휴",
    "approved-version": "승인된 버전입니다.",
    "version-not-approved": "보고된 버전이 승인 목록에 없습니다.",
    "not-allowed": "제품 보고가 허용되지 않았습니다.",
    "baseline-unapproved": "승인된 기준이 없습니다.",
    "not-reported": "제품 보고가 없습니다.",
    "invalid-report": "보고를 확인할 수 없습니다.",
    "generation-mismatch": "보고 세대가 현재 기기 세대와 일치하지 않습니다.",
    "stale-report": "보고 유효 시간이 지났습니다.",
    "verification-failed": "검증 실패", "report-check-failed": "보고 확인 실패",
  },
  en: {
    title: "Patch compliance", read: "Check again", idle: "Check patch compliance against the current baseline.",
    loading: "Checking patch compliance.", error: "Could not load patch compliance.",
    product: "Product", device: "Device", version: "Reported version", failure: "Failure evidence",
    recheck: "Recheck", reboot: "Reboot", activity: "User activity",
    compliant: "Compliant", noncompliant: "Noncompliant", unknown: "Unknown", none: "None",
    required: "Required", deferred: "Deferred", active: "Active", inactive: "Idle",
    "approved-version": "The reported version is approved.",
    "version-not-approved": "The reported version is outside the approved list.",
    "not-allowed": "Reporting for this product is disallowed.",
    "baseline-unapproved": "An approved baseline is unavailable.",
    "not-reported": "No report for this product.",
    "invalid-report": "The report could not be verified.",
    "generation-mismatch": "The report generation differs from the current device generation.",
    "stale-report": "The report has expired.",
    "verification-failed": "Verification failed", "report-check-failed": "Report check failed",
  },
};

interface Props {
  readonly sessionKey: string | null;
  readonly selection: PatchSelection | null;
  readonly language: keyof typeof messages;
  readonly read: ReadPatchPosture;
}

type View = { kind: "idle" | "loading" | "error" } | { kind: "result"; result: PatchPostureResult };

function PatchRead({ selection, language, read, sessionKey }: Props & { selection: PatchSelection; sessionKey: string }) {
  const [view, setView] = useState<View>({ kind: "idle" });
  const pending = useRef<AbortController | null>(null);
  const heading = useId();
  const labels = messages[language];

  useLayoutEffect(() => () => pending.current?.abort(), []);

  async function refresh() {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setView({ kind: "loading" });
    try {
      const response = await read(selection, controller.signal, sessionKey);
      if (controller.signal.aborted) return;
      const result = parsePatchPosture(response, selection);
      if (!controller.signal.aborted) setView(result ? { kind: "result", result } : { kind: "error" });
    } catch {
      if (!controller.signal.aborted) setView({ kind: "error" });
    }
  }

  const result = view.kind === "result" ? view.result : null;
  return (
    <section className="patch-posture" lang={language} aria-labelledby={heading}>
      <h2 id={heading}>{labels.title}</h2>
      <dl>
        <div><dt>{labels.device}</dt><dd>{selection.deviceId}</dd></div>
        <div><dt>{labels.product}</dt><dd>{selection.productId}</dd></div>
      </dl>
      <button type="button" onClick={refresh}>{labels.read}</button>
      <div role="status" aria-atomic="true">
        {result && <p className="patch-posture-status" data-state={result.status}>
          <strong>{labels[result.status]}</strong> {labels[result.reason]}
        </p>}
        {view.kind === "idle" && <p>{labels.idle}</p>}
        {view.kind === "loading" && <p>{labels.loading}</p>}
      </div>
      {view.kind === "error" && <p role="alert">{labels.error}</p>}
      {result && result.status !== "unknown" && (
        <dl>
          <div><dt>{labels.version}</dt><dd>{result.version}</dd></div>
          <div><dt>{labels.failure}</dt><dd>{result.failure ? labels[result.failure] :
            result.recheck === "unknown" ? labels.unknown : labels.none}</dd></div>
          <div><dt>{labels.recheck}</dt><dd>{labels[result.recheck]}</dd></div>
          <div><dt>{labels.reboot}</dt><dd>{labels[result.reboot]}</dd></div>
          <div><dt>{labels.activity}</dt><dd>{labels[result.activity === "idle" ? "inactive" : result.activity]}</dd></div>
        </dl>
      )}
    </section>
  );
}

export function PatchPosture({ selection, language, read, sessionKey }: Props) {
  const [reader, setReader] = useState({ read, revision: 0 });
  if (reader.read !== read) {
    setReader({ read, revision: reader.revision + 1 });
    return null;
  }
  if (!selection || !sessionKey) return null;
  const key = JSON.stringify([sessionKey, reader.revision, patchSelectionKey(selection)]);
  return <PatchRead key={key} {...{ selection, language, read, sessionKey }} />;
}
