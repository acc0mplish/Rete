import { allowedPrintScope, samePrintScope } from "./session-print-policy.ts";
import type { PrintContext, PrintScope } from "./session-print-policy.ts";
import { hasPrintEnvelope, MAX_PRINT_BYTES } from "./print-receipt.ts";
import type { PrintReceipt } from "./print-receipt.ts";

export type { PrintContext, PrintGates, PrintScope } from "./session-print-policy.ts";
export { MAX_PRINT_BYTES } from "./print-receipt.ts";
export type { PrintReceipt } from "./print-receipt.ts";

/** Test-only sink. Borrowed local bytes are cleared when this synchronous callback returns. */
export type PrintSink = (pdf: Uint8Array) => undefined;
type PrintSource = () => Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>;
type Phase = "loading" | "ready" | "releasing";

type Job = {
  id: number;
  phase: Phase;
  bytes?: Uint8Array;
  settle?: (receipt: PrintReceipt) => void;
  terminal?: PrintReceipt;
};

const MAX_PRINT_JOBS = 8;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const readBuffer = Object.getOwnPropertyDescriptor(typedArray, "buffer")!.get!;
const readByteLength = Object.getOwnPropertyDescriptor(typedArray, "byteLength")!.get!;

export function createPrintQueue(sink?: PrintSink) {
  let scope: PrintScope | null = null;
  let nextId = 1;
  const jobs = new Map<number, Job>();

  function remove(job: Job, receipt: PrintReceipt): PrintReceipt {
    jobs.delete(job.id);
    job.bytes?.fill(0);
    job.bytes = undefined;
    job.settle?.(receipt);
    job.settle = undefined;
    job.terminal = receipt;
    return receipt;
  }

  function update(context: PrintContext | null): void {
    const next = allowedPrintScope(context);
    const invalidated = scope && (!next || !samePrintScope(scope, next));
    scope = next;
    if (invalidated) {
      for (const job of jobs.values()) remove(job, { status: "permission-lost", jobId: job.id });
    }
  }

  function getSnapshot() {
    return {
      available: scope !== null && typeof sink === "function",
      jobs: Array.from(jobs.values(), ({ id, phase, bytes }) => ({ id, phase, byteLength: bytes?.length })),
    };
  }

  async function enqueue(requested: PrintScope, consent: boolean, load: PrintSource): Promise<PrintReceipt> {
    if (consent !== true) return { status: "consent-required" };
    if (!scope || !samePrintScope(scope, requested) || typeof sink !== "function") return { status: "blocked" };
    if (jobs.size >= MAX_PRINT_JOBS) return { status: "queue-full" };

    const job: Job = { id: nextId++, phase: "loading" };
    jobs.set(job.id, job);
    return new Promise<PrintReceipt>((resolve) => {
      job.settle = resolve;
      void Promise.resolve().then(() => jobs.has(job.id) ? load() : undefined).then((source) => {
        if (!jobs.has(job.id)) return;
        if (source == null) return remove(job, { status: "missing-content", jobId: job.id });
        if (!(source instanceof Uint8Array) || !(readBuffer.call(source) instanceof ArrayBuffer)) {
          return remove(job, { status: "invalid-content", jobId: job.id });
        }
        const size = readByteLength.call(source);
        if (size === 0) return remove(job, { status: "invalid-content", jobId: job.id });
        if (size > MAX_PRINT_BYTES) return remove(job, { status: "too-large", jobId: job.id });

        job.bytes = new Uint8Array(source);
        if (!hasPrintEnvelope(job.bytes)) return remove(job, { status: "invalid-content", jobId: job.id });
        job.phase = "ready";
        job.settle?.({ status: "ready", jobId: job.id });
        job.settle = undefined;
      }).catch(() => {
        if (jobs.has(job.id)) remove(job, { status: "load-failed", jobId: job.id });
      });
    });
  }

  function cancel(jobId: number): PrintReceipt {
    const job = jobs.get(jobId);
    if (!job) return { status: "not-ready", jobId };
    return remove(job, { status: "cancelled", jobId });
  }

  function approve(requested: PrintScope, jobId: number, approval: boolean): PrintReceipt {
    if (approval !== true) return { status: "approval-required", jobId };
    if (!scope || !samePrintScope(scope, requested) || typeof sink !== "function") {
      return { status: "blocked", jobId };
    }
    const job = jobs.get(jobId);
    if (!job || jobs.values().next().value !== job || job.phase !== "ready" || !job.bytes) {
      return { status: "not-ready", jobId };
    }

    job.phase = "releasing";
    let status: "released" | "output-failed" = "output-failed";
    try {
      if (sink(job.bytes) === undefined) status = "released";
    } catch {
      // Output failure releases the slot and clears the borrowed bytes.
    }
    return job.terminal ?? remove(job, { status, jobId });
  }

  return { update, getSnapshot, enqueue, cancel, approve };
}
