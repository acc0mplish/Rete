import { onCaptureInvalidated, type CaptureCapability, type CaptureScope } from "./capture-access.ts";
import type { Region } from "./capture-annotation.ts";
import { ocrAuthority, validOcrRegion, type OcrAction, type OcrAudit, type OcrOutcome } from "./ocr-policy.ts";
import { createOcrAudit, type OcrClipboard, type OcrView } from "./ocr-result.ts";
import { MAX_OCR_TEXT_LENGTH, normalizeOcrText } from "./ocr-edit.ts";

export type LocalRecognizer = Readonly<{
  recognize(image: ImageData, signal: AbortSignal): Promise<string>;
}>;

type PlatformTextDetector = {
  detect(image: ImageData, signal?: AbortSignal): Promise<readonly { rawValue: string }[]>;
};

// The trusted host supplies a native detector only when it can attest offline operation.
// No global discovery, model downloads, or remote recognition fallback.
export function platformOcrAdapter(detector?: PlatformTextDetector): LocalRecognizer | undefined {
  if (!detector || typeof detector.detect !== "function") return;
  return {
    async recognize(image, signal) {
      signal.throwIfAborted();
      const lines = await detector.detect(image, signal);
      signal.throwIfAborted();
      return lines.map(({ rawValue }) => rawValue).join("\n");
    },
  };
}

export type OcrOptions = Readonly<{
  scope?: CaptureScope;
  capability?: CaptureCapability;
  recognizer?: LocalRecognizer;
  clipboard?: OcrClipboard;
  audit?: (event: OcrAudit) => void;
}>;

export type OcrEditorView = OcrView & { readonly hasResult: boolean; readonly editorKey: number };

export function bindScreenOcr({ scope, capability, recognizer, clipboard, audit: auditSink }: OcrOptions,
                              publish: (view: OcrEditorView) => void) {
  const authority = ocrAuthority(capability, scope && { ...scope });
  const audit = createOcrAudit();
  const doc = authority.source?.ownerDocument;
  let observing = false;
  let optedIn = false;
  let disposed = false;
  let text: string | undefined;
  let editorKey = 0;
  let request: { action: OcrAction; controller: AbortController; stop?: OcrOutcome } | undefined;
  let unsubscribe: (() => void) | undefined;

  function report(status?: OcrOutcome) {
    const pending = !!request && !request.stop;
    if (!disposed) publish({
      pending, text: pending ? "" : text ?? "", hasResult: !pending && text !== undefined, editorKey, status,
    });
  }

  function stop(reason: OcrOutcome, clear: boolean) {
    if (clear) {
      text = undefined;
      editorKey++;
    }
    if (request && !request.stop) {
      request.stop = reason;
      request.controller.abort();
      finish(request.action, reason, false);
    }
    report(reason);
  }

  function refresh() {
    const capture = authority.denial("recognize");
    if (capture) stop(capture, true);
    else if (request?.action === "copy" && !request.stop) {
      const denial = authority.denial("copy");
      if (denial) stop(denial, false);
    }
  }

  function background() { stop("inactive", true); }
  function visibility() { if (doc?.hidden) background(); }
  const detach = capability && onCaptureInvalidated(capability, background);
  try {
    unsubscribe = authority.subscribe?.(refresh);
    observing = typeof unsubscribe === "function";
  } catch { /* Missing change notifications close the authority boundary. */ }
  doc?.addEventListener("visibilitychange", visibility);
  doc?.defaultView?.addEventListener("pagehide", background);

  function denial(action: OcrAction): OcrOutcome | undefined {
    if (disposed) return "inactive";
    if (!optedIn) return "optIn";
    if (!recognizer) return "recognizer";
    if (!observing) return "inactive";
    return authority.denial(action) ?? (action === "copy" && !clipboard ? "clipboard" : undefined);
  }

  function finish(action: OcrAction, outcome: OcrOutcome, update = true) {
    const event = Object.freeze({ action, decision: outcome === "recognized" || outcome === "copied"
      ? "allowed" : "refused", outcome } satisfies OcrAudit);
    audit.record(event);
    try { auditSink?.(event); } catch { /* The local metadata record is already retained. */ }
    if (update) report(outcome);
    return outcome;
  }

  async function run(action: OcrAction, region?: Region): Promise<OcrOutcome> {
    if (request && !request.stop) return finish(action, "busy", false);
    const blocked = denial(action);
    if (blocked) {
      if (authority.denial("recognize")) text = undefined;
      return finish(action, blocked);
    }
    const selection = region && { ...region };
    if (action === "recognize" && (!selection ||
        !validOcrRegion(selection, authority.width ?? 0, authority.height ?? 0))) {
      text = undefined;
      return finish(action, "region");
    }
    if (action === "copy" && !text?.trim()) return finish(action, "noResult");

    const job: NonNullable<typeof request> = { action, controller: new AbortController() };
    request = job;
    editorKey++;
    if (action === "recognize") text = undefined;
    report();
    let outcome: OcrOutcome = "failed";
    let image: ImageData | undefined;
    const clearImage = () => image?.data.fill(0);
    job.controller.signal.addEventListener("abort", clearImage, { once: true });
    const recheck = () => job.stop ?? denial(action);
    try {
      const initial = recheck();
      if (initial) outcome = initial;
      else if (action === "recognize" && selection) {
        const context = authority.source?.getContext("2d");
        if (!context) throw new Error("Sample unavailable");
        image = context.getImageData(selection.x, selection.y, selection.width, selection.height);
        job.controller.signal.throwIfAborted();
        const value = await recognizer!.recognize(image, job.controller.signal);
        const revoked = recheck();
        if (revoked) outcome = revoked;
        else if (typeof value !== "string" || value.length > MAX_OCR_TEXT_LENGTH) outcome = "failed";
        else if (!value.trim()) outcome = "empty";
        else {
          text = normalizeOcrText(value);
          outcome = "recognized";
        }
      } else {
        const commit = await clipboard!.prepare(job.controller.signal);
        const revoked = recheck();
        if (revoked) outcome = revoked;
        else if (!text?.trim()) outcome = "noResult";
        else {
          commit(text);
          outcome = recheck() ?? "copied";
        }
      }
    } catch {
      outcome = recheck() ?? "failed";
    } finally {
      job.controller.signal.removeEventListener("abort", clearImage);
      clearImage();
    }
    const current = request === job;
    if (current) {
      request = undefined;
      const revoked = authority.denial("recognize");
      if (revoked) {
        text = undefined;
        outcome = revoked;
      }
    }
    return job.stop ?? finish(action, outcome, current);
  }

  function canEdit() {
    const blocked = denial("recognize");
    if (blocked) stop(blocked, true);
    return !blocked && text !== undefined && (!request || !!request.stop);
  }

  return {
    canEdit,
    edit(value: string) {
      if (request?.action === "copy" && !request.stop) {
        stop(denial("copy") ?? "cancelled", true);
        return;
      }
      if (!canEdit() || value.length > MAX_OCR_TEXT_LENGTH) return;
      text = normalizeOcrText(value);
      report();
    },
    audit: audit.snapshot,
    setOptIn(value: boolean) {
      optedIn = value === true;
      if (optedIn) report(denial("recognize"));
      else stop("optIn", true);
    },
    recognize: (region: Region) => run("recognize", region),
    copy: () => run("copy"),
    cancel: () => stop("cancelled", true),
    dispose() {
      disposed = true;
      stop("inactive", true);
      detach?.();
      doc?.removeEventListener("visibilitychange", visibility);
      doc?.defaultView?.removeEventListener("pagehide", background);
      try { unsubscribe?.(); } catch { /* The binding is already closed. */ }
    },
  };
}
