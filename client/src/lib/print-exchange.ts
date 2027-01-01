import { hasPrintEnvelope, MAX_PRINT_BYTES } from "./print-receipt.ts";
import { allowedPrintScope, samePrintScope, snapshotPrintScope } from "./session-print-policy.ts";
import type { PrintContext, PrintScope } from "./session-print-policy.ts";

export type PrintAuthority = () => PrintContext | null;
export type PrintRequest = Readonly<{ id: number; scope: PrintScope }>;
export type PrintResponse = Readonly<{ request: PrintRequest; pdf: Uint8Array }>;
export type PrintBridge = (request: PrintRequest, signal: AbortSignal) => Promise<PrintResponse | null>;

// Long enough for a person to choose a local document; cancellation still
// aborts through the request signal and late replies are rejected.
export const PRINT_EXCHANGE_TIMEOUT_MS = 60_000;
let readBuffer: (this: Uint8Array) => ArrayBufferLike | undefined;
let readByteLength: (this: Uint8Array) => number;
function typedArrayReaders() {
  if (readBuffer === undefined) {
    const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
    readBuffer = Object.getOwnPropertyDescriptor(typedArray, "buffer")!.get!;
    readByteLength = Object.getOwnPropertyDescriptor(typedArray, "byteLength")!.get!;
  }
  return { readBuffer, readByteLength };
}

export function readPrintAuthority(read: PrintAuthority): PrintScope | null {
  try {
    return allowedPrintScope(read());
  } catch {
    return null;
  }
}

export function copyPrintPdf(pdf: Uint8Array): Uint8Array | null {
  if (!(pdf instanceof Uint8Array)) return null;
  const { readBuffer: buffer, readByteLength: byteLength } = typedArrayReaders();
  if (!(buffer.call(pdf) instanceof ArrayBuffer)) return null;
  const size = byteLength.call(pdf);
  if (size === 0 || size > MAX_PRINT_BYTES) return null;
  const copy = new Uint8Array(pdf);
  if (hasPrintEnvelope(copy)) return copy;
  copy.fill(0);
  return null;
}

function fields(value: unknown, keys: string[]): boolean {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return (prototype === null || prototype === Object.prototype)
    && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"));
}

export function snapshotRequest(value: PrintRequest): PrintRequest | null {
  try {
    if (!fields(value, ["scope", "id"])) return null;
    const { scope, id } = value;
    if (!Number.isSafeInteger(id) || id < 1 ||
      !fields(scope, ["localPeerId", "remotePeerId", "sessionId", "connectionEpoch"])) return null;
    const owned = snapshotPrintScope(scope);
    return owned && { id, scope: owned };
  } catch {
    return null;
  }
}

/** One responder per paired adapter lifetime. Report any transient withdrawal with invalidate(). */
export function createPrintResponder(read: PrintAuthority, render: () => Promise<Uint8Array>) {
  let lastId = 0;
  let active = false;
  let revision = 0;

  function invalidate() {
    revision++;
  }

  async function respond(request: PrintRequest, consent: boolean): Promise<PrintResponse | null> {
    if (consent !== true || active) return null;
    const started = revision;
    active = true;
    try {
      const incoming = snapshotRequest(request);
      if (!incoming || incoming.id <= lastId) return null;
      const { scope, id } = incoming;
      const hostScope = {
        ...scope, localPeerId: scope.remotePeerId, remotePeerId: scope.localPeerId,
      };
      const before = readPrintAuthority(read);
      if (!before || !samePrintScope(before, hostScope) || started !== revision) return null;
      lastId = id;
      const source = await render();
      const after = readPrintAuthority(read);
      if (!after || !samePrintScope(after, hostScope) || started !== revision) return null;
      const pdf = copyPrintPdf(source);
      return pdf && { request: { id, scope }, pdf };
    } finally {
      active = false;
    }
  }

  return { respond, invalidate };
}
