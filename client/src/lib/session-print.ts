import { allowedPrintScope, samePrintScope, snapshotPrintScope } from "./session-print-policy.ts";
import type { PrintContext, PrintScope } from "./session-print-policy.ts";
import { hasPrintEnvelope, MAX_PRINT_BYTES } from "./print-receipt.ts";
import type { PrintReceipt } from "./print-receipt.ts";

export type { PrintContext, PrintGates, PrintScope } from "./session-print-policy.ts";
export { MAX_PRINT_BYTES } from "./print-receipt.ts";
export type { PrintReceipt } from "./print-receipt.ts";

export type PrintJobToken = object;

/** Test-only sink. Borrowed local bytes are cleared when this synchronous callback returns. */
export type PrintSink = (pdf: Uint8Array, token?: PrintJobToken) => undefined;
type PrintSource = (token: PrintJobToken) => Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>;
type Phase = "loading" | "ready" | "releasing";

type Job = {
  id: number;
  token: PrintJobToken;
  scope: PrintScope;
  phase: Phase;
  bytes?: Uint8Array;
  settle?: (receipt: PrintReceipt) => void;
  terminal?: PrintReceipt;
};

const owners = /* @__PURE__ */ new WeakMap<PrintJobToken, Job>();
const claimed = /* @__PURE__ */ new WeakSet<PrintJobToken>();

export function claimPrintJob(token: PrintJobToken, scope: PrintScope): boolean {
  const job = owners.get(token);
  if (!job || job.phase !== "loading" || claimed.has(token) || !samePrintScope(job.scope, scope)) return false;
  claimed.add(token);
  return true;
}

export function releasingPrintJob(token: PrintJobToken): boolean {
  return owners.get(token)?.phase === "releasing";
}

const MAX_PRINT_JOBS = 8;
let readBufferReader: (this: Uint8Array) => ArrayBufferLike | undefined;
let readByteLengthReader: (this: Uint8Array) => number;
function typedArrayReaders() {
  if (readBufferReader === undefined) {
    const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
    readBufferReader = Object.getOwnPropertyDescriptor(typedArray, "buffer")!.get!;
    readByteLengthReader = Object.getOwnPropertyDescriptor(typedArray, "byteLength")!.get!;
  }
  return { readBuffer: readBufferReader, readByteLength: readByteLengthReader };
}

/**
 * Trusted synchronous adapters must expose coherent scope and gate records per read.
 * Report every withdrawal via update(null), including transient losses between reads.
 * Same-scope renewals require both grants. A nested update during validation withdraws
 * both grants and requires a fresh update after the callback returns.
 */
export function createPrintQueue(sink?: PrintSink) {
  let authority: PrintContext | null = null;
  let scope: PrintScope | null = null;
  let nextId = 1;
  const jobs = new Map<number, Job>();

  function remove(job: Job, receipt: PrintReceipt): PrintReceipt {
    owners.delete(job.token);
    jobs.delete(job.id);
    if (job.bytes && typedArrayReaders().readByteLength.call(job.bytes)) Uint8Array.prototype.fill.call(job.bytes, 0);
    job.bytes = undefined;
    job.settle?.(receipt);
    job.settle = undefined;
    job.terminal = receipt;
    return receipt;
  }

  function purge(): void {
    for (const job of [...jobs.values()]) remove(job, { status: "permission-lost", jobId: job.id });
  }

  let validating = false;
  let interrupted = false;

  function recheck(replacement?: PrintContext | null): PrintScope | null {
    if (validating) {
      if (replacement !== undefined) {
        interrupted = true;
        authority = scope = null;
        purge();
      }
      return null;
    }
    validating = true;
    interrupted = false;
    try {
      const incoming = replacement === undefined ? authority : replacement;
      const next = allowedPrintScope(incoming);
      if (interrupted) return null;
      // Incoming getters can revoke the incumbent. Only compare owned values after this read.
      const incumbent = scope && next && replacement !== undefined ? allowedPrintScope(authority) : next;
      if (interrupted) return null;
      const lost = scope && (!next || !incumbent || !samePrintScope(scope, incumbent) || !samePrintScope(scope, next));
      authority = incoming;
      scope = next;
      if (lost) {
        purge();
        return null;
      }
      return scope;
    } finally {
      validating = false;
    }
  }

  function update(context: PrintContext | null): void {
    recheck(context ?? null);
  }

  function getSnapshot() {
    recheck();
    return {
      available: !validating && scope !== null && typeof sink === "function",
      jobs: Array.from(jobs.values(), ({ id, phase, bytes }) => ({ id, phase, byteLength: bytes?.length })),
    };
  }

  async function enqueue(requested: PrintScope, consent: boolean, load: PrintSource): Promise<PrintReceipt> {
    const target = consent === true && snapshotPrintScope(requested);
    const current = recheck();
    if (consent !== true) return { status: "consent-required" };
    if (!current || !target || !samePrintScope(current, target) || typeof sink !== "function") {
      return { status: "blocked" };
    }
    if (jobs.size >= MAX_PRINT_JOBS) return { status: "queue-full" };

    const job: Job = { id: nextId++, token: Object.freeze({}), scope: { ...current }, phase: "loading" };
    owners.set(job.token, job);
    jobs.set(job.id, job);
    return new Promise<PrintReceipt>((resolve) => {
      job.settle = resolve;
      void Promise.resolve().then(() => {
        if (!jobs.has(job.id)) return undefined;
        const allowed = recheck();
        if (!allowed || !samePrintScope(allowed, job.scope)) return undefined;
        return load(job.token);
      }).then((source) => {
        if (!jobs.has(job.id)) return;
        const allowed = recheck();
        if (!allowed || !samePrintScope(allowed, job.scope)) return;
        if (source == null) return remove(job, { status: "missing-content", jobId: job.id });
        if (!(source instanceof Uint8Array) || !(typedArrayReaders().readBuffer.call(source) instanceof ArrayBuffer)) {
          return remove(job, { status: "invalid-content", jobId: job.id });
        }
        const size = typedArrayReaders().readByteLength.call(source);
        if (size === 0) return remove(job, { status: "invalid-content", jobId: job.id });
        if (size > MAX_PRINT_BYTES) return remove(job, { status: "too-large", jobId: job.id });

        job.bytes = new Uint8Array(source);
        if (!hasPrintEnvelope(job.bytes)) return remove(job, { status: "invalid-content", jobId: job.id });
        const stillAllowed = recheck();
        if (!stillAllowed || !samePrintScope(stillAllowed, job.scope)) return;
        job.phase = "ready";
        job.settle?.({ status: "ready", jobId: job.id });
        job.settle = undefined;
      }).catch(() => {
        recheck();
        if (jobs.has(job.id)) remove(job, { status: "load-failed", jobId: job.id });
      });
    });
  }

  function cancel(jobId: number): PrintReceipt {
    recheck();
    const job = jobs.get(jobId);
    if (!job) return { status: "not-ready", jobId };
    return remove(job, { status: "cancelled", jobId });
  }

  function approve(requested: PrintScope, jobId: number, approval: boolean): PrintReceipt {
    const target = approval === true && snapshotPrintScope(requested);
    const before = recheck();
    if (approval !== true) return { status: "approval-required", jobId };
    if (!before || !target || !samePrintScope(before, target) || typeof sink !== "function") {
      return { status: "blocked", jobId };
    }
    const job = jobs.get(jobId);
    if (!job || jobs.values().next().value !== job || job.phase !== "ready" || !job.bytes) {
      return { status: "not-ready", jobId };
    }

    const matches = samePrintScope(job.scope, target);
    const confirmed = recheck();
    if (!matches || !confirmed || !samePrintScope(confirmed, job.scope) || !jobs.has(job.id) || !job.bytes) {
      return job.terminal ?? { status: "blocked", jobId };
    }
    job.phase = "releasing";
    const borrowed = job.bytes;
    let receipt: PrintReceipt = { status: "permission-lost", jobId };
    try {
      let output = false;
      try {
        output = sink(borrowed, job.token) === undefined;
      } catch {
        // Only the sink can report an output failure.
      } finally {
        // A reentrant withdrawal may already have removed the job and cleared its bytes.
        if (typedArrayReaders().readByteLength.call(borrowed)) Uint8Array.prototype.fill.call(borrowed, 0);
        else output = false;
        job.bytes = undefined;
      }
      const live = !job.terminal && snapshotPrintScope(requested);
      const after = recheck();
      if (!output) receipt = { status: "output-failed", jobId };
      else if (live && samePrintScope(target, live) && after && samePrintScope(after, job.scope)
        && jobs.get(jobId) === job) receipt = { status: "released", jobId };
    } finally {
      if (!job.terminal) remove(job, receipt);
    }
    return job.terminal ?? receipt;
  }

  return { update, getSnapshot, enqueue, cancel, approve };
}
