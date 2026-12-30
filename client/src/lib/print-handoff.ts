import { copyPrintPdf, PRINT_EXCHANGE_TIMEOUT_MS, readPrintAuthority, snapshotRequest } from "./print-exchange.ts";
import type { PrintAuthority, PrintBridge, PrintRequest } from "./print-exchange.ts";
import { claimPrintJob, releasingPrintJob, type PrintJobToken } from "./session-print.ts";
import type { PrintSink } from "./session-print.ts";
import { samePrintScope } from "./session-print-policy.ts";

/**
 * SessionPrint calls load after consent and sink after queue approval. The queue owns
 * cancellation and review bytes. The adapter must report withdrawals via invalidate(),
 * including a transient remote withdrawal that is followed by a grant at the same epoch.
 */
export function createPrintHandoff(read: PrintAuthority, bridge: PrintBridge, output: PrintSink) {
  let nextId = 1;
  let pending: AbortController | undefined;
  let generation = 0;
  let accepted: { generation: number; request: PrintRequest; original: Uint8Array; token: PrintJobToken } | undefined;

  function supersede() {
    const revision = ++generation;
    accepted?.original.fill(0);
    accepted = undefined;
    const current = pending;
    pending = undefined;
    current?.abort();
    return revision;
  }

  function invalidate() {
    supersede();
  }

  async function load(token: PrintJobToken): Promise<Uint8Array | null> {
    const revision = supersede();
    if (revision !== generation) return null;
    const operation = new AbortController();
    pending = operation;
    const { signal } = operation;
    const timeout = setTimeout(() => operation.abort(), PRINT_EXCHANGE_TIMEOUT_MS);
    try {
      const scope = readPrintAuthority(read);
      if (!scope || signal.aborted || !Number.isSafeInteger(nextId) || !claimPrintJob(token, scope)) return null;
      const request = Object.freeze({ id: nextId++, scope });
      const cancelled = new Promise<null>(resolve => {
        signal.addEventListener("abort", () => resolve(null), { once: true });
      });
      const response = await Promise.race([cancelled, bridge(request, signal)]);
      if (signal.aborted || !response) return null;
      const reply = snapshotRequest(response.request);
      if (!reply || reply.id !== request.id || !samePrintScope(scope, reply.scope)) return null;
      const pdf = copyPrintPdf(response.pdf);
      const current = readPrintAuthority(read);
      if (!pdf) return null;
      if (revision !== generation || signal.aborted || !current || !samePrintScope(scope, current)) {
        pdf.fill(0);
        return null;
      }
      accepted = { generation: revision, request, original: pdf, token };
      return pdf.slice();
    } finally {
      clearTimeout(timeout);
      if (pending === operation) pending = undefined;
    }
  }

  const sink: PrintSink = (pdf, token) => {
    const job = accepted;
    const current = readPrintAuthority(read);
    if (!job || accepted !== job || job.generation !== generation
      || !current || !samePrintScope(job.request.scope, current)) {
      if (job && accepted === job) invalidate();
      throw new Error("Print exchange permission lost");
    }
    const { original } = job;
    if (!token || token !== job.token || !releasingPrintJob(token)
      || !(pdf instanceof Uint8Array) || pdf.length !== original.length
      || !original.every((byte, index) => pdf[index] === byte)
      || accepted !== job || !releasingPrintJob(token)) throw new Error("Print exchange request mismatch");
    accepted = undefined;
    try {
      return output(original);
    } finally {
      if (original.byteLength) original.fill(0);
      else throw new Error("Print output detached borrowed bytes");
    }
  };

  return { load, sink, invalidate };
}
