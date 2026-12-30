import {
  inspectCommand, parseInspection, parseReceipt, withdrawCommand,
  type RoleBinding, type WithdrawCommand,
} from "./wire.ts";

export type { RoleBinding, RolePermission } from "./wire.ts";

const path = "/synthetic/organization/roles";
const contentType = "application/json";
const responseLimit = 4096;
const timeoutMs = 10_000;
const errorStatuses = new Set([400, 401, 403, 409, 503]);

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

async function request<Command extends RoleBinding, Result>(
  action: "inspect" | "withdraw",
  input: Command,
  callerSignal: AbortSignal,
  validate: (input: Command) => Command,
  parse: (body: string, command: Command) => Result,
): Promise<Result> {
  let command: Command;
  let body: string;
  try {
    command = validate(input);
    body = JSON.stringify(Object.assign(Object.create(null), command));
  } catch {
    throw { status: 400 };
  }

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
      headers: { Accept: contentType, "Content-Type": contentType, "X-Rete-Role-Action": action },
    });
    if (signal.aborted || response.redirected || response.url !== url || window.location.origin !== origin) {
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
    return parse(responseBody, command);
  } catch {
    throw { status };
  }
}

export async function inspectRole(binding: RoleBinding, signal: AbortSignal) {
  return request("inspect", binding, signal, inspectCommand, parseInspection);
}

export async function withdrawRole(command: WithdrawCommand, signal: AbortSignal) {
  return request("withdraw", command, signal, withdrawCommand, parseReceipt);
}
