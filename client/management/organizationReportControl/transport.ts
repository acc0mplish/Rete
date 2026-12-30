import {
  changeCommand, inspectCommand, parseChange, parseObservation,
  type ReportAction, type ReportBinding, type ReportObservation,
} from "./wire.ts";

export type { ReportBinding, ReportObservation } from "./wire.ts";

const path = "/synthetic/organization/report-control";
const contentType = "application/json";
const responseLimit = 4096;
const timeoutMs = 10_000;
const errorStatuses = new Set([400, 401, 403, 404, 409, 503]);

function discard(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function readBody(response: Response, signal: AbortSignal): Promise<string> {
  const length = response.headers.get("Content-Length");
  if (!response.body || response.headers.get("Content-Type") !== contentType ||
      response.headers.get("Cache-Control")?.toLowerCase() !== "no-store" ||
      (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > responseLimit))) {
    discard(response);
    throw new TypeError();
  }

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let bytes = 0;
    let body = "";
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) return body + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > responseLimit) throw new TypeError();
      body += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function post<Result>(
  action: ReportAction,
  body: string,
  callerSignal: AbortSignal,
  parse: (responseBody: string) => Result,
): Promise<Result> {
  let status = 503;
  try {
    const signal = AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)]);
    signal.throwIfAborted();
    const origin = window.location.origin;
    const url = origin + path;
    if (window.location.protocol !== "https:" || !window.isSecureContext || window.origin !== origin ||
        new URL(path, document.baseURI).href !== url) throw new TypeError();
    const response = await window.fetch(path, {
      method: "POST",
      mode: "cors",
      credentials: "same-origin",
      redirect: "error",
      cache: "no-store",
      signal,
      body,
      headers: {
        Accept: contentType,
        "Content-Type": contentType,
        "X-Rete-Report-Action": action,
      },
    });
    if (signal.aborted || response.redirected || response.url !== url ||
        window.location.origin !== origin || window.origin !== origin) {
      discard(response);
      throw new TypeError();
    }
    if (response.status !== 200) {
      discard(response);
      if (errorStatuses.has(response.status)) status = response.status;
      throw new TypeError();
    }
    const responseBody = await readBody(response, signal);
    signal.throwIfAborted();
    if (window.location.origin !== origin || window.origin !== origin ||
        new URL(path, document.baseURI).href !== url) throw new TypeError();
    return parse(responseBody);
  } catch {
    throw { status };
  }
}

export async function inspectReport(
  binding: ReportBinding,
  signal: AbortSignal,
): Promise<ReportObservation> {
  let command: ReportBinding;
  let body: string;
  try {
    command = inspectCommand(binding);
    body = JSON.stringify(command);
  } catch {
    throw { status: 400 };
  }
  return post("inspect", body, signal, responseBody => parseObservation(responseBody, command));
}

export async function changeReport(
  action: "suspend" | "resume",
  prior: ReportObservation,
  signal: AbortSignal,
): Promise<ReportObservation> {
  let prepared: ReturnType<typeof changeCommand>;
  let body: string;
  try {
    prepared = changeCommand(action, prior);
    body = JSON.stringify(prepared.command);
  } catch {
    throw { status: 400 };
  }
  return post(prepared.action, body, signal, responseBody =>
    parseChange(responseBody, prepared.action, prepared.prior));
}
