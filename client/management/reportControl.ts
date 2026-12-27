import type { DeviceId, DeviceRecord, ReportControl } from "../src/components/management/contracts.ts";

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validTimestamp(value: unknown): boolean {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) &&
    new Date(time).toISOString() === (value.includes(".") ? value : value.replace("Z", ".000Z"));
}

export function validReportControl(value: unknown, id: DeviceId): value is ReportControl {
  return record(value) && value.id === id &&
    typeof value.generation === "number" && Number.isSafeInteger(value.generation) && value.generation > 0 &&
    typeof value.suspended === "boolean" &&
    typeof value.revision === "string" && value.revision.length === 64 && /^[0-9a-f]{64}$/.test(value.revision) &&
    Array.isArray(value.events) && value.events.length <= 20 &&
    value.events.every(event => record(event) &&
      (event.action === "suspend" || event.action === "resume") &&
      typeof event.actor === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(event.actor) &&
      validTimestamp(event.recordedAt));
}

export function validDetailReportControl(device: DeviceRecord): boolean {
  const { reportControl, enrollment, reportSuspended } = device;
  return reportControl === undefined ||
    (validReportControl(reportControl, device.id) &&
      (enrollment === undefined || reportControl.generation === enrollment?.generation) &&
      reportSuspended === (reportControl.suspended ? true : undefined));
}
