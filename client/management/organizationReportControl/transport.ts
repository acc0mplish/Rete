import {
  changeCommand, inspectCommand, readControl, type ReportBinding, type ReportChangeAction,
  type ReportObservation,
} from "./wire.ts";

export type { ReportBinding, ReportObservation } from "./wire.ts";

// Production report control endpoints already exposed by the management server:
//   GET  /api/management/clients/:id          (device detail with reportControl)
//   POST /api/management/report-controls/:id  (suspend / resume)
const API = "/api/management";
const contentType = "application/json";
const timeoutMs = 10_000;
const errorStatuses = new Set([400, 401, 403, 404, 409, 503]);

async function post<Result>(
  url: string,
  init: RequestInit,
  callerSignal: AbortSignal | undefined,
  parse: (data: unknown) => Result,
): Promise<Result> {
  let signal: AbortSignal;
  try {
    signal = callerSignal ? AbortSignal.any([callerSignal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
  } catch {
    throw { status: 0 };
  }
  let response: Response;
  try {
    signal.throwIfAborted();
    response = await fetch(url, { ...init, signal });
  } catch {
    throw { status: 0 };
  }
  if (signal.aborted) {
    void response.body?.cancel().catch(() => {});
    throw { status: 0 };
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw { status: errorStatuses.has(response.status) ? response.status : 503 };
  }
  try {
    const data: unknown = await response.json();
    signal.throwIfAborted();
    return parse(data);
  } catch (error) {
    if (error && typeof error === "object" && "status" in error) throw error;
    throw { status: 503 };
  }
}

export async function inspectReport(
  binding: ReportBinding,
  signal?: AbortSignal,
): Promise<ReportObservation> {
  let command: ReportBinding;
  try {
    command = inspectCommand(binding);
  } catch {
    throw { status: 400 };
  }
  return post(API + "/clients/" + command.deviceId, {
    method: "GET",
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "strict-origin",
    headers: { Accept: contentType, "X-Rete-Scope-Revision": command.scopeRevision },
  }, signal, data => {
    if (typeof data !== "object" || data === null) throw { status: 503 };
    const record = data as Record<string, unknown>;
    if (record.scopeRevision !== command.scopeRevision) throw { status: 409 };
    const device = record.device;
    if (typeof device !== "object" || device === null) throw { status: 503 };
    const detail = device as Record<string, unknown>;
    if (detail.id !== command.deviceId) throw { status: 404 };
    let control: ReturnType<typeof readControl>;
    try {
      control = readControl(detail.reportControl, command.deviceId);
    } catch {
      throw { status: 503 };
    }
    return Object.freeze({
      organizationId: command.organizationId,
      deviceId: command.deviceId,
      scopeRevision: command.scopeRevision,
      generation: control.generation,
      suspended: control.suspended,
      revision: control.revision,
    });
  });
}

export async function changeReport(
  action: "suspend" | "resume",
  prior: ReportObservation,
  signal?: AbortSignal,
): Promise<ReportObservation> {
  let prepared: ReturnType<typeof changeCommand>;
  try {
    prepared = changeCommand(action, prior);
  } catch {
    throw { status: 400 };
  }
  const change: ReportChangeAction = prepared.action;
  return post(API + "/report-controls/" + prepared.command.deviceId, {
    method: "POST",
    mode: "same-origin",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "strict-origin",
    headers: {
      Accept: contentType,
      "Content-Type": contentType,
      "X-Rete-Scope-Revision": prepared.command.scopeRevision,
    },
    body: JSON.stringify({ action: change, revision: prepared.command.revision }),
  }, signal, data => {
    const previous = prepared.prior;
    let control: ReturnType<typeof readControl>;
    try {
      control = readControl(data, prepared.command.deviceId);
    } catch {
      throw { status: 503 };
    }
    if (control.generation !== previous.generation ||
        control.suspended !== (change === "suspend") ||
        control.revision === previous.revision) {
      throw { status: 409 };
    }
    return Object.freeze({
      organizationId: previous.organizationId,
      deviceId: previous.deviceId,
      scopeRevision: previous.scopeRevision,
      generation: control.generation,
      suspended: control.suspended,
      revision: control.revision,
    });
  });
}
