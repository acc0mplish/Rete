import type { ReportWatchAttempt } from "./contracts.ts";

export type JournalFields = {
  id: string;
  generation: string;
  operationId: string;
  attempt: string;
  sequence: string;
  phase: string;
};

export type JournalTarget = {
  id: string;
  generation: number;
  operationId: string;
  attempts: readonly ReportWatchAttempt[];
};

export type JournalRecovery = {
  state: string;
  localSequence: string;
};

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function positiveInteger(value: string): number | null {
  if (!/^[1-9][0-9]*$/.test(value)) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : null;
}

export function compareJournal(
  target: JournalTarget,
  fields: JournalFields,
  recovery?: JournalRecovery,
): "invalid" | "device" | "generation" | "operation" | "attempt" | "sequence" |
   "checking" | "inconsistent" | "received" | "unconfirmed" {
  const { id, operationId, phase } = fields;
  const generation = positiveInteger(fields.generation);
  const attempt = positiveInteger(fields.attempt);
  const sequence = positiveInteger(fields.sequence);
  if (
    !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
    operationId.length !== 36 || !UUID_V4.test(operationId) ||
    generation === null || attempt === null || attempt > 3 || sequence === null ||
    (phase !== "starting" && phase !== "sending" && phase !== "accepted")
  ) return "invalid";

  const hasRecovery = recovery !== undefined && (recovery.state !== "" || recovery.localSequence !== "");
  const localSequence = hasRecovery ? positiveInteger(recovery.localSequence) : null;
  if (hasRecovery && (
    (recovery.state !== "recorded" && recovery.state !== "checking") || localSequence === null
  )) return "invalid";

  if (id !== target.id) return "device";
  if (generation !== target.generation) return "generation";
  if (operationId !== target.operationId) return "operation";

  const matches = target.attempts.filter((entry) => entry.attempt === attempt);
  const [match] = matches;
  if (matches.length !== 1 || match === undefined) return "attempt";
  if (match.sequence !== sequence) return "sequence";

  if (hasRecovery && recovery.state === "checking") return "checking";
  if (localSequence !== null && (localSequence < sequence || phase !== "accepted")) return "inconsistent";

  return match.state === "received" && phase === "accepted" ? "received" : "unconfirmed";
}
