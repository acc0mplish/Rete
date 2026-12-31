import type { PrintContext, PrintSink, createPrintQueue } from "./session-print.ts";

/** Session-owned print binding supplied by a trusted document-output provider. */
export type SessionPrintBinding = Readonly<{
  context: PrintContext | null;
  load: Parameters<ReturnType<typeof createPrintQueue>["enqueue"]>[2];
  sink?: PrintSink;
}>;

const SESSION_TOOL_PROFILES = ["full", "controller"] as const;

export function sessionToolProfileSupported(profile: string): boolean {
  return SESSION_TOOL_PROFILES.some((supported) => supported === profile);
}

/** Print stays reachable independently of OCR only in profiles that own session tools. */
export function sessionPrintEntryVisible(built: boolean, profile: string): boolean {
  return built === true && sessionToolProfileSupported(profile);
}
