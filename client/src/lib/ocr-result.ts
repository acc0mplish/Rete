import type { OcrAudit, OcrOutcome } from "./ocr-policy.ts";

export type OcrView = Readonly<{
  pending: boolean;
  text: string;
  status?: OcrOutcome;
}>;

// Preparation receives no text. Only a trusted platform writer with a synchronous
// commit can be used. Commit must consume the text immediately and never queue it.
export type OcrClipboard = Readonly<{
  prepare(signal: AbortSignal): Promise<(text: string) => undefined>;
}>;

export function createOcrAudit() {
  const records: OcrAudit[] = [];
  return {
    record(event: OcrAudit) {
      if (records.length === 100) records.shift();
      records.push(Object.freeze(event));
    },
    snapshot: () => records.slice(),
  };
}
