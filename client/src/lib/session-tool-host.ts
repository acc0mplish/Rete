import type { OcrProfileSource } from "./ocr-profile.ts";
import type { PlatformOfflineTextDetector } from "./offline-ocr-provider.ts";
import type { OcrOptions } from "./screen-ocr.ts";
import type { LocalTesseractConfig } from "./local-tesseract-detector.ts";
import type { PrintAuthority, PrintBridge } from "./print-exchange.ts";
import type { PrintSink } from "./session-print.ts";
import type { SessionServicesProvider } from "./session-services.ts";

export type { LocalTesseractConfig, LocalTesseractLanguage, LocalTesseractRunner } from "./local-tesseract-detector.ts";

/** Trusted local OCR configuration supplied by the product host. */
export type SessionOcrHostConfig = Readonly<{
  /** Session-owner profile attestation. Defaults to an enabled local profile. */
  profile?: OcrProfileSource;
  /** Already-attested offline detector; takes precedence over tesseract. */
  detector?: PlatformOfflineTextDetector;
  /** Local Tesseract executable/model configuration. */
  tesseract?: LocalTesseractConfig;
  clipboard?: OcrOptions["clipboard"];
  audit?: OcrOptions["audit"];
}>;

/** Trusted host print authority, document bridge and approved local output path. */
export type SessionPrintHostConfig = Readonly<{
  /** Current print authority for the exact session; return null when not approved. */
  authority?: PrintAuthority | null;
  /** Host document bridge bound to the exact session; absent when no approved host path exists. */
  transport?: PrintBridge | null;
  /** Local approved output sink bound to the exact session; absent when no real output exists. */
  output?: PrintSink | null;
}>;

export type SessionOcrHostSource = SessionOcrHostConfig | ((session: object) => SessionOcrHostConfig | undefined);
export type SessionPrintHostSource = SessionPrintHostConfig | ((session: object) => SessionPrintHostConfig | undefined);

/**
 * Host-installed configuration seam for normal product sessions. Hosts install
 * the local Tesseract executable/model (and optional runner bridge) plus the
 * local print authority/bridge/output path before sessions bind. Absent pieces
 * keep the corresponding session tool unavailable.
 */
export type SessionToolHost = Readonly<{
  ocr?: SessionOcrHostSource;
  print?: SessionPrintHostSource;
}>;

/** A SessionServicesProvider that also releases its lifecycle-bound bindings. */
export type SessionToolServicesProvider = SessionServicesProvider & Readonly<{ dispose(): void }>;

type InstalledHost = Readonly<{ host: SessionToolHost }>;
let installed: InstalledHost | undefined;

/** Install the trusted host configuration; returns a cleanup that restores the prior host. */
export function installSessionToolHost(host: SessionToolHost | null | undefined): () => void {
  if (host != null && typeof host !== "object") throw new TypeError("Invalid session tool host");
  const previous = installed;
  const entry = host == null ? undefined : { host };
  installed = entry;
  return () => {
    if (installed === entry) installed = previous;
  };
}

function resolveHostConfig<T>(
  source: T | ((session: object) => T | undefined) | undefined,
  session: object,
  owner: object,
): T | undefined {
  try {
    if (!source) return undefined;
    const value = typeof source === "function"
      ? (source as (this: object, session: object) => T | undefined).call(owner, session)
      : source;
    return value && typeof value === "object" ? value : undefined;
  } catch {
    return undefined;
  }
}

export function getSessionOcrHost(session: object): SessionOcrHostConfig | undefined {
  const host = installed?.host;
  if (!host) return undefined;
  return resolveHostConfig(host.ocr, session, host);
}

export function getSessionPrintHost(session: object): SessionPrintHostConfig | undefined {
  const host = installed?.host;
  if (!host) return undefined;
  return resolveHostConfig(host.print, session, host);
}
