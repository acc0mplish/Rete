export const MAX_PRINT_BYTES = 8 * 1024 * 1024;

export type PrintReceipt =
  | Readonly<{ status: "ready" | "released" | "cancelled"; jobId: number }>
  | Readonly<{
      status: "blocked" | "consent-required" | "approval-required" | "queue-full"
        | "not-ready" | "missing-content" | "invalid-content" | "too-large"
        | "load-failed" | "output-failed" | "permission-lost";
      jobId?: number;
    }>;

function matches(bytes: Uint8Array, offset: number, marker: string): boolean {
  for (let index = 0; index < marker.length; index++) {
    if (bytes[offset + index] !== marker.charCodeAt(index)) return false;
  }
  return true;
}

/** Envelope check for the synthetic fixture format. */
export function hasPrintEnvelope(bytes: Uint8Array): boolean {
  if (!matches(bytes, 0, "%PDF-") || !matches(bytes, 6, ".")
    || (bytes[5] !== 49 && bytes[5] !== 50) || !(bytes[7] >= 48 && bytes[7] <= 57)
    || (bytes[8] !== 10 && bytes[8] !== 13)) return false;

  let end = bytes.length;
  while (end > 9 && (bytes[end - 1] === 10 || bytes[end - 1] === 13)) end--;
  return end > 14 && matches(bytes, end - 5, "%%EOF")
    && (bytes[end - 6] === 10 || bytes[end - 6] === 13);
}
