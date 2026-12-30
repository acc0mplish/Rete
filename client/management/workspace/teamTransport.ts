import { validTeamAlias, type TeamCommand, type TeamTransport } from "../organizationTeam/model.ts";

const path = "/synthetic/organization/teams";
const json = "application/json";
const responseLimit = 256 * 1024;

function fixtureOrigin(): string {
  if (typeof window === "undefined" || window.top !== window || !window.isSecureContext) throw { status: 0 };
  const origin = window.location.origin;
  const match = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(origin);
  if (!match || match[0] !== origin || Number(match[1]) > 65535 || window.origin !== origin) throw { status: 0 };
  return origin;
}

function identifier(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= limit && !/[^A-Za-z0-9_-]/.test(value);
}

function commandBody(command: TeamCommand): string {
  if (!command || typeof command !== "object") throw { status: 400 };
  const prototype: unknown = Object.getPrototypeOf(command);
  if ((prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(command).length !== 7) throw { status: 400 };

  function field(name: string): unknown {
    const property = Object.getOwnPropertyDescriptor(command, name);
    if (!property?.enumerable || !Object.hasOwn(property, "value")) throw { status: 400 };
    return property.value;
  }

  const organizationId = field("organizationId");
  const principalId = field("principalId");
  const scopeRevision = field("scopeRevision");
  const version = field("version");
  const memberId = field("memberId");
  if (!identifier(organizationId, 64) || !identifier(principalId, 64) || !identifier(scopeRevision, 128) ||
      !identifier(version, 128) || !identifier(memberId, 64)) throw { status: 400 };
  const binding = { organizationId, principalId, scopeRevision, version, memberId };
  const action = field("action");
  if (action === "assign") {
    const teamId = field("teamId");
    if (teamId === null || identifier(teamId, 64)) return JSON.stringify({ ...binding, action, teamId });
  }
  if (action === "edit") {
    const alias = field("alias");
    if (alias === null || validTeamAlias(alias)) return JSON.stringify({ ...binding, action, alias });
  }
  throw { status: 400 };
}

function discard(response: Response) {
  void response.body?.cancel().catch(() => {});
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get("Content-Length");
  if (!response.body || response.headers.get("Content-Type") !== json ||
      (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > responseLimit))) {
    discard(response);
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

export function createTeamTransport(): TeamTransport {
  const origin = fixtureOrigin();
  const url = origin + path;

  async function request(caller: AbortSignal, body?: string): Promise<unknown> {
    if (fixtureOrigin() !== origin) throw { status: 0 };
    const signal = AbortSignal.any([caller, AbortSignal.timeout(5000)]);
    const headers: Record<string, string> = { Accept: json, "X-Rete-Team-Action": body === undefined ? "read" : "change" };
    if (body !== undefined) headers["Content-Type"] = json;
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await window.fetch(url, {
        method: body === undefined ? "GET" : "POST", credentials: "same-origin", mode: "cors",
        redirect: "error", cache: "no-store", signal, headers, body,
      });
    } catch {
      throw { status: 0 };
    }
    if (signal.aborted || response.redirected || response.url !== url) {
      discard(response);
      throw { status: 0 };
    }
    if (response.status !== 200) {
      discard(response);
      throw { status: response.status };
    }
    try {
      if (fixtureOrigin() !== origin) {
        discard(response);
        throw { status: 0 };
      }
      const value = await readJson(response, signal);
      if (fixtureOrigin() !== origin) throw { status: 0 };
      return value;
    } catch {
      throw { status: 0 };
    }
  }

  return {
    load: signal => request(signal),
    save: async (command, signal) => request(signal, commandBody(command)),
  };
}
