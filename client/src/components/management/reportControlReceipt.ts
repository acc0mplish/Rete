import { validReportControl } from "../../../management/reportControl.ts";
import type { ReportControl } from "./contracts.ts";

export function matchesReportControlReceipt(
  before: ReportControl,
  after: ReportControl,
  actorId: string,
): boolean {
  const id = before?.id;
  if (typeof id !== "string" || !validReportControl(before, id) || !validReportControl(after, id)) {
    return false;
  }

  if (
    before.generation !== after.generation ||
    before.suspended === after.suspended ||
    before.revision === after.revision
  ) {
    return false;
  }

  const action = before.suspended ? "resume" : "suspend";
  const [latest, ...history] = after.events;
  const previous = before.events.slice(0, 19);
  if (latest?.action !== action || latest.actor !== actorId || history.length !== previous.length) {
    return false;
  }

  return history.every((event, index) => {
    const prior = previous[index];
    return event !== undefined && prior !== undefined &&
      event.action === prior.action &&
      event.actor === prior.actor &&
      event.recordedAt === prior.recordedAt;
  });
}
