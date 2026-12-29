export type OcrProfile = Readonly<{
  enabled?: boolean;
  organizationAllows?: boolean;
  licenseAllows?: boolean;
  localRecognitionAvailable?: boolean;
}>;

export type OcrProfileSource = Readonly<{
  current(): OcrProfile | undefined;
  // Notify synchronously on every change, including withdrawal before restoration.
  subscribe(changed: () => void): () => void;
}>;

export type OcrProfileDenial = "build" | "setting" | "organization" | "license" | "local";

export function ocrProfileDenial(
  built: boolean,
  source: OcrProfileSource | undefined,
): OcrProfileDenial | undefined {
  if (built !== true) return "build";
  try {
    const profile = source?.current();
    if (profile?.enabled !== true) return "setting";
    if (profile.organizationAllows !== true) return "organization";
    if (profile.licenseAllows !== true) return "license";
    if (profile.localRecognitionAvailable === true) return;
  } catch {
    return "setting";
  }
  return "local";
}
