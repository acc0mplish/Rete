const SESSION_PATH = "/synthetic/organization/session";
const REQUEST_TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 256;
const REVISION = /^[0-9a-f]{32}$/;

// Match the single-field wire format before any parser can discard duplicate keys.
const SESSION_JSON = /^[ \t\r\n]*\{[ \t\r\n]*"scopeRevision"[ \t\r\n]*:[ \t\r\n]*"([0-9a-f]{32})"[ \t\r\n]*\}[ \t\r\n]*(?![\s\S])/;

function sessionError() {
  return new Error("Workspace session request failed");
}

async function requireEmptyLogout(response: Response, signal: AbortSignal): Promise<void> {
  const body = response.body;
  if (body === null) return;
  if (!(body instanceof ReadableStream) || response.bodyUsed) throw sessionError();

  const reader = body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done === true && value === undefined) return;
      if (done !== false || !(value instanceof Uint8Array) || value.byteLength !== 0) throw sessionError();
      // A producer of empty chunks must still let the request deadline fire.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

async function readRevision(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body ||
      response.headers.get("content-type")?.toLowerCase() !== "application/json" ||
      response.headers.get("cache-control")?.toLowerCase() !== "no-store") {
    throw sessionError();
  }

  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const bytes = new Uint8Array(MAX_RESPONSE_BYTES);
    let length = 0;
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - length) throw sessionError();
      bytes.set(value, length);
      length += value.byteLength;
    }
    signal.throwIfAborted();
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, length));
    const revision = SESSION_JSON.exec(body)?.[1];
    if (!revision) throw sessionError();
    return revision;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export async function workspaceSession(
  action: "current" | "login" | "logout",
  revision?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const headers: Record<string, string> = { "X-Rete-Workspace-Action": action };
  if (action === "logout") {
    if (typeof revision !== "string" || revision.length !== 32 || !REVISION.test(revision)) throw sessionError();
    headers["X-Rete-Session-Revision"] = revision;
  } else if ((action !== "current" && action !== "login") || revision !== undefined) {
    throw sessionError();
  }

  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response: Response | undefined;
  try {
    requestSignal.throwIfAborted();
    response = await fetch(SESSION_PATH, {
      method: "POST",
      headers,
      mode: "cors",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      signal: requestSignal,
    });
    requestSignal.throwIfAborted();
    if (response.redirected) throw sessionError();
    if (action === "current" && response.status === 401) return null;
    if (action === "logout") {
      if (response.status !== 204) throw sessionError();
      await requireEmptyLogout(response, requestSignal);
      requestSignal.throwIfAborted();
      return null;
    }
    if (response.status !== 200) throw sessionError();
    return await readRevision(response, requestSignal);
  } catch {
    throw sessionError();
  } finally {
    try {
      void response?.body?.cancel().catch(() => {});
    } catch {
      // Malformed response cleanup must not expose raw errors.
    }
  }
}
