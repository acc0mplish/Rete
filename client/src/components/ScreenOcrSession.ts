import type { CaptureCapability, CaptureScope } from "../lib/capture-access.ts";
import type { OcrProfileSource } from "../lib/ocr-profile.ts";
import type { LocalRecognizer, OcrOptions } from "../lib/screen-ocr.ts";

/** Session-owned OCR input. Approval and profile updates remain owned by the supplier. */
export type SessionOcrBinding = Readonly<{
  scope: CaptureScope;
  capability: CaptureCapability;
  profile: OcrProfileSource;
  recognizer: LocalRecognizer;
  clipboard?: OcrOptions["clipboard"];
  audit?: OcrOptions["audit"];
}>;

/** Only a binding for this exact session, with live screen inputs, may open OCR. */
export function sessionOcrBindingFor(
  binding: SessionOcrBinding | undefined,
  sessionId: string,
): SessionOcrBinding | undefined {
  if (!binding || typeof sessionId !== "string" || !sessionId) return undefined;
  const { scope, capability, profile, recognizer } = binding;
  if (!scope || !capability || !profile || !recognizer) return undefined;
  if (scope.sessionId !== sessionId) return undefined;
  if (typeof scope.surfaceId !== "string" || !scope.surfaceId) return undefined;
  if (typeof scope.grantId !== "string" || !scope.grantId) return undefined;
  return binding;
}

export function sessionOcrEntryVisible(built: boolean, profile: string): boolean {
  return built === true && (profile === "full" || profile === "controller");
}
