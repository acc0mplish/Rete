// Product host bridge for session OCR and local print tools (#171).
//
// Installs the trusted session tool host for the packaged desktop app:
// OCR uses the local Tesseract discovered by the Rust host and executes it
// through a bounded Tauri command; print lets the user choose one local PDF
// and hands it to the operating system print spooler only after confirmation.
import { invoke as tauriInvoke, isTauri } from "@tauri-apps/api/core";
import type { PrintBridge, PrintRequest } from "./print-exchange.ts";
import type { PrintContext, PrintSink } from "./session-print.ts";
import type { LocalTesseractConfig, LocalTesseractLanguage, LocalTesseractRunner } from "./local-tesseract-detector.ts";
import {
  installSessionToolHost,
  type SessionOcrHostConfig,
  type SessionPrintHostConfig,
  type SessionPrintHostSource,
  type SessionToolHost,
} from "./session-tool-host.ts";

export type ToolHostInvoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;
export type PdfPicker = (signal: AbortSignal) => Promise<Uint8Array | null>;

export type ProductSessionToolHostOptions = Readonly<{
  invoke?: ToolHostInvoke;
  tauri?: boolean;
  pickPdf?: PdfPicker;
}>;

const MAX_PDF_BYTES = 8 * 1024 * 1024;

function validAbsolutePath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) return false;
  return (value.startsWith("/") && value.length > 1) ||
    /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function validLanguage(value: unknown): value is LocalTesseractLanguage {
  return value === "eng" || value === "kor" || value === "kor+eng";
}

type OcrConfig = Readonly<{
  executable: string;
  language: LocalTesseractLanguage;
  modelPath?: string;
}>;

function normalizeOcrConfig(raw: unknown): OcrConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const { executable, language, modelPath } = raw as Record<string, unknown>;
  if (!validAbsolutePath(executable) || !validLanguage(language)) return undefined;
  if (modelPath !== undefined && modelPath !== null && !validAbsolutePath(modelPath)) return undefined;
  return {
    executable,
    language,
    ...(typeof modelPath === "string" ? { modelPath } : {}),
  };
}

function abortError(): Error {
  const error = new Error("Tesseract aborted");
  error.name = "AbortError";
  return error;
}

/** Bridge one Tesseract detector invocation to the bounded Rust host command. */
export function createTesseractRunner(invoke: ToolHostInvoke): LocalTesseractRunner {
  return ({ executable, args, input, signal }) => new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const finish = (run: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      run();
    };
    const onAbort = () => finish(() => reject(abortError()));
    signal?.addEventListener("abort", onAbort, { once: true });
    let bytes: number[];
    try {
      bytes = Array.from(input);
    } catch {
      finish(() => reject(new Error("Tesseract OCR failed")));
      return;
    }
    void Promise.resolve()
      .then(() => invoke("session_ocr_run", {
        executable,
        args: [...args],
        input: bytes,
      }))
      .then(
        (value) => finish(() => {
          if (typeof value !== "string") reject(new Error("Tesseract OCR failed"));
          else resolve(value);
        }),
        () => finish(() => reject(new Error("Tesseract OCR failed"))),
      );
  });
}

/** Ask the user to choose one local PDF through the webview file picker. */
export function pickLocalPdf(signal: AbortSignal): Promise<Uint8Array | null> {
  if (typeof document === "undefined" || typeof document.createElement !== "function") {
    return Promise.resolve(null);
  }
  return new Promise<Uint8Array | null>((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "application/pdf,.pdf";
    input.style.position = "fixed";
    input.style.left = "-10000px";
    input.style.opacity = "0";
    input.style.pointerEvents = "none";
    let settled = false;
    let focusTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (focusTimer !== undefined) clearTimeout(focusTimer);
      signal.removeEventListener("abort", onAbort);
      window.removeEventListener("focus", onFocus, true);
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      try { input.remove(); } catch { /* The picker node is already detached. */ }
    };
    const finish = (value: Uint8Array | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const onAbort = () => finish(null);
    const onCancel = () => finish(null);
    const onFocus = () => {
      if (focusTimer !== undefined) return;
      focusTimer = setTimeout(() => {
        if (!settled && !(input.files && input.files.length > 0)) finish(null);
      }, 300);
    };
    const onChange = () => {
      const file = input.files?.[0];
      if (!file || file.size <= 0 || file.size > MAX_PDF_BYTES) {
        finish(null);
        return;
      }
      void file.arrayBuffer().then(
        (buffer) => finish(buffer.byteLength <= MAX_PDF_BYTES ? new Uint8Array(buffer) : null),
        () => finish(null),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    input.addEventListener("change", onChange, { once: true });
    input.addEventListener("cancel", onCancel, { once: true });
    window.addEventListener("focus", onFocus, true);
    document.body?.appendChild(input);
    try {
      input.click();
    } catch {
      finish(null);
    }
  });
}

function printContext(session: object): PrintContext | null {
  try {
    const value = session as Record<string, unknown>;
    const kind = value.kind;
    if (kind !== undefined && kind !== null && kind !== "desktop") return null;
    if (value.state !== "live" || value.mode !== "desktop" || value.closedReason != null) return null;
    if (value.viewOnly || value.viewOnlyPending || value.viewOnlyLocked) return null;
    const sessionId = value.id;
    const quality = value.qualityConnection;
    const epoch = value.transportEpoch;
    if (typeof sessionId !== "string" || sessionId.length === 0) return null;
    if (typeof quality !== "number" || !Number.isSafeInteger(quality) || quality < 0) return null;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) return null;
    const hostKey = typeof value.hostKey === "string" && value.hostKey.length > 0 ? value.hostKey : sessionId;
    return Object.freeze({
      syntheticPeers: true as const,
      scope: Object.freeze({
        sessionId,
        localPeerId: `local:${sessionId}`,
        remotePeerId: `remote:${hostKey}`,
        connectionEpoch: epoch,
      }),
      gates: Object.freeze({
        includedInBuild: true,
        enabled: true,
        organizationAllows: true,
        entitled: true,
        localSupportsPrint: true,
        remoteSupportsPrint: true,
      }),
    });
  } catch {
    return null;
  }
}

function createPrintHost(
  session: object,
  invoke: ToolHostInvoke,
  pickPdf: PdfPicker,
): SessionPrintHostConfig {
  const authority = () => printContext(session);
  const transport: PrintBridge = async (request: PrintRequest, signal: AbortSignal) => {
    if (signal.aborted) return null;
    const pdf = await pickPdf(signal);
    if (!pdf || signal.aborted || pdf.length === 0 || pdf.length > MAX_PDF_BYTES) return null;
    return { request, pdf };
  };
  const output: PrintSink = (pdf) => {
    // Copy before the print handoff zeroes its borrowed buffer when this
    // synchronous sink returns.
    const bytes = Array.from(pdf);
    void Promise.resolve().then(() => invoke("session_print_pdf", { pdf: bytes })).catch(() => {});
    return undefined;
  };
  return { authority, transport, output };
}

function defaultInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  return args === undefined ? tauriInvoke(command) : tauriInvoke(command, args);
}

/**
 * Install the trusted product host when running inside the packaged desktop
 * app. Returns a cleanup function; resolves to a no-op outside Tauri.
 */
export async function installProductSessionToolHost(
  options: ProductSessionToolHostOptions = {},
): Promise<() => void> {
  const tauri = options.tauri ?? isTauri();
  if (!tauri) return () => {};
  const invoke = options.invoke ?? defaultInvoke;
  let ocrConfig: OcrConfig | undefined;
  try {
    ocrConfig = normalizeOcrConfig(await invoke("session_ocr_config"));
  } catch {
    ocrConfig = undefined;
  }
  const tesseract: LocalTesseractConfig | undefined = ocrConfig
    ? {
        executable: ocrConfig.executable,
        language: ocrConfig.language,
        ...(ocrConfig.modelPath !== undefined ? { modelPath: ocrConfig.modelPath } : {}),
        run: createTesseractRunner(invoke),
      }
    : undefined;
  const ocr: SessionOcrHostConfig | undefined = tesseract ? { tesseract } : undefined;
  const pickPdf = options.pickPdf ?? pickLocalPdf;
  const print: SessionPrintHostSource = (session: object) => createPrintHost(session, invoke, pickPdf);
  const host: SessionToolHost = {
    ...(ocr !== undefined ? { ocr } : {}),
    print,
  };
  return installSessionToolHost(host);
}
