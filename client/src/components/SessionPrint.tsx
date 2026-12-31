import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPrintQueue, type PrintContext, type PrintReceipt, type PrintScope, type PrintSink } from "../lib/session-print";
import { allowedPrintScope } from "../lib/session-print-policy";
import "./sessionPrint.css";

const labels = {
  en: {
    title: "Session PDF queue",
    denied: "Session PDF output is blocked by policy or unavailable.",
    idle: "Review a synthetic local PDF before releasing a copy.",
    consent: "I agree to load this synthetic PDF for review.",
    load: "Load PDF for review", retry: "Retry PDF review", loading: "Loading PDF…",
    ready: "PDF ready for review.", approve: "Release one copy", cancel: "Cancel PDF",
    released: "One local PDF copy released.", cancelled: "PDF cancelled.",
    failed: "Could not prepare or release the PDF.", preview: "Synthetic PDF",
  },
  ko: {
    title: "세션 PDF 대기열",
    denied: "정책에 의해 차단되었거나 세션 PDF 출력을 사용할 수 없습니다.",
    idle: "사본을 만들기 전에 로컬 합성 PDF를 확인하세요.",
    consent: "검토를 위해 이 합성 PDF를 불러오는 데 동의합니다.",
    load: "검토할 PDF 불러오기", retry: "PDF 검토 다시 시도", loading: "PDF 불러오는 중…",
    ready: "PDF를 검토할 수 있습니다.", approve: "사본 1개 만들기", cancel: "PDF 취소",
    released: "로컬 PDF 사본 1개를 만들었습니다.", cancelled: "PDF를 취소했습니다.",
    failed: "PDF를 준비하거나 사본을 만들지 못했습니다.", preview: "합성 PDF",
  },
};

export interface SessionPrintProps {
  lang: keyof typeof labels;
  context: PrintContext | null;
  load: Parameters<ReturnType<typeof createPrintQueue>["enqueue"]>[2];
  sink?: PrintSink;
}

type Copy = (typeof labels)[keyof typeof labels];
type Phase = "idle" | "loading" | "ready" | "released" | "cancelled" | "failed";
type Attempt = { id: number };

function receiptPhase(receipt: PrintReceipt): Phase {
  return receipt.status === "cancelled" || receipt.status === "released" ? receipt.status : "failed";
}

export default function SessionPrint({ lang, context, load, sink }: SessionPrintProps) {
  const heading = useId();
  const copy = labels[lang];
  const scope = allowedPrintScope(context);
  return (
    <section className="session-print" lang={lang} aria-labelledby={heading}>
      <h2 id={heading}>{copy.title}</h2>
      {context && scope && sink ? (
        <PrintAttempt key={JSON.stringify(scope)} {...{ copy, context, scope, load, sink, lang }} />
      ) : <p role="status">{copy.denied}</p>}
    </section>
  );
}

function PrintAttempt({ copy, context, scope, load, sink, lang }: {
  copy: Copy;
  context: PrintContext;
  scope: PrintScope;
} & Pick<SessionPrintProps, "load" | "sink" | "lang">) {
  const queue = useMemo(() => createPrintQueue(sink), [sink]);
  const attempt = useRef<Attempt | null>(null);
  const consent = useRef(false);
  const lifecycle = useRef(0);
  const [checked, setChecked] = useState(false);
  const [phase, setPhase] = useState<Phase>("idle");
  const [size, setSize] = useState<number>();

  useLayoutEffect(() => {
    setPhase("idle");
    setChecked(false);
    setSize(undefined);
    return () => {
      attempt.current = null;
      consent.current = false;
      queue.update(null);
    };
  }, [queue]);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const dispose = () => {
      lifecycle.current += 1;
      consent.current = false;
      setChecked(false);
      setSize(undefined);
      const current = attempt.current;
      if (!current) return;
      attempt.current = null;
      setPhase(receiptPhase(queue.cancel(current.id)));
    };
    const onVisibility = () => {
      if (document.visibilityState === "hidden" || document.hidden) dispose();
    };
    const onPageHide = () => dispose();
    document.addEventListener("visibilitychange", onVisibility);
    if (typeof window !== "undefined") window.addEventListener("pagehide", onPageHide);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      if (typeof window !== "undefined") window.removeEventListener("pagehide", onPageHide);
    };
  }, [queue]);

  useLayoutEffect(() => {
    queue.update(context);
    if (attempt.current && !queue.getSnapshot().jobs.some(job => job.id === attempt.current?.id)) {
      attempt.current = null;
      setPhase("failed");
    }
    consent.current = false;
    setChecked(false);
  }, [queue, context]);

  function finish(receipt: PrintReceipt) {
    attempt.current = null;
    setSize(undefined);
    setPhase(receiptPhase(receipt));
  }

  async function request() {
    if (!consent.current || attempt.current) return;
    const generation = lifecycle.current;
    consent.current = false;
    setChecked(false);
    setSize(undefined);
    queue.update(context);
    const pending = queue.enqueue(scope, true, load);
    const job = queue.getSnapshot().jobs[0];
    if (!job) {
      setPhase("failed");
      return;
    }
    const current = { id: job.id };
    attempt.current = current;
    if (lifecycle.current !== generation) {
      attempt.current = null;
      setPhase(receiptPhase(queue.cancel(current.id)));
      return;
    }
    setPhase("loading");
    const receipt = await pending;
    if (attempt.current !== current || lifecycle.current !== generation) return;
    const head = queue.getSnapshot().jobs[0];
    if (receipt.status === "ready" && head?.id === receipt.jobId && head.phase === "ready") {
      setSize(head.byteLength);
      setPhase("ready");
    } else {
      finish(receipt);
    }
  }

  function cancel() {
    const current = attempt.current;
    if (current) finish(queue.cancel(current.id));
  }

  function approve() {
    const current = attempt.current;
    if (!current) return;
    attempt.current = null;
    queue.update(context);
    finish(queue.approve(scope, current.id, true));
  }

  const active = phase === "loading" || phase === "ready";
  return (
    <>
      <p role="status">{copy[phase]}</p>
      {phase === "ready" && size !== undefined && (
        <p>{copy.preview} · {new Intl.NumberFormat(lang).format(size)} B</p>
      )}
      {!active && phase !== "released" && (
        <label>
          <input type="checkbox" checked={checked} onChange={event => {
            consent.current = event.currentTarget.checked;
            setChecked(consent.current);
          }} />
          <span>{copy.consent}</span>
        </label>
      )}
      <div className="session-print-actions">
        {phase === "ready" && <button type="button" onClick={approve}>{copy.approve}</button>}
        {active && <button type="button" onClick={cancel}>{copy.cancel}</button>}
        {!active && phase !== "released" && (
          <button type="button" disabled={!checked} onClick={() => void request()}>
            {phase === "idle" ? copy.load : copy.retry}
          </button>
        )}
      </div>
    </>
  );
}
