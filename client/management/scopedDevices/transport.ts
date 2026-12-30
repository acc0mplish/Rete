import type { DeviceCommand, DeviceTransport } from "./model.ts";

const path = "/synthetic/organization/devices";
const contentType = "application/json";
const responseLimit = 256 * 1024;

function fixtureOrigin(): string {
  if (typeof window === "undefined" || window.top !== window || !window.isSecureContext) throw { status: 0 };
  const origin = window.location.origin;
  const match = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
  if (!match || match[0] !== origin || Number(match[1]) > 65535 || window.origin !== origin) throw { status: 0 };
  return origin;
}

function commandBody(command: DeviceCommand): string {
  if (!command || typeof command !== "object") throw { status: 400 };
  const prototype = Object.getPrototypeOf(command);
  if (prototype !== Object.prototype && prototype !== null) throw { status: 400 };
  const keys = Reflect.ownKeys(command);
  const { action, query, id } = Object.getOwnPropertyDescriptors(command);
  if (action?.value === "list" && keys.length === 2 &&
      typeof query?.value === "string" && query.value.length <= 200) {
    return JSON.stringify({ action: "list", query: query.value });
  }
  if (action?.value === "detail" && keys.length === 2 &&
      typeof id?.value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id.value)) {
    return JSON.stringify({ action: "detail", id: id.value });
  }
  if (action?.value === "export" && keys.length === 1) return JSON.stringify({ action: "export" });
  throw { status: 400 };
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("Content-Length");
  if (!response.body || response.headers.get("Content-Type") !== contentType ||
      (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > responseLimit))) {
    void response.body?.cancel().catch(() => {});
    throw { status: 0 };
  }

  const reader = response.body.getReader();
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let received = 0;
    let body = "";
    while (true) {
      signal.throwIfAborted();
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      received += chunk.value.byteLength;
      if (received > responseLimit) throw { status: 0 };
      body += decoder.decode(chunk.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createDeviceTransport(): DeviceTransport {
  const origin = fixtureOrigin();
  const url = origin + path;
  return {
    async request(command, signal) {
      if (fixtureOrigin() !== origin) throw { status: 0 };
      const body = commandBody(command);
      let response: Response;
      try {
        signal.throwIfAborted();
        response = await window.fetch(url, {
          method: "POST", credentials: "same-origin", mode: "cors", redirect: "error",
          cache: "no-store", signal, body,
          headers: { Accept: contentType, "Content-Type": contentType, "X-Rete-Device-Action": "review" },
        });
      } catch {
        throw { status: 0 };
      }
      if (signal.aborted || fixtureOrigin() !== origin || response.redirected || response.url !== url) {
        void response.body?.cancel().catch(() => {});
        throw { status: 0 };
      }
      if (response.status !== 200) {
        void response.body?.cancel().catch(() => {});
        throw { status: response.status };
      }
      try {
        return await readJson(response, signal);
      } catch {
        throw { status: 0 };
      }
    },
  };
}
