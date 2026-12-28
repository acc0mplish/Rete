import type { BulkPreflightItem } from "./contracts.ts";
import { copyPreflight } from "./preflightCompare.ts";

export const platformSignals = ["userInstall", "service", "tray", "signedOut", "portalCapture", "portalInput", "blocked", "headless"] as const;

export type PlatformSignal = (typeof platformSignals)[number];

export function platformSignalsFor(item: BulkPreflightItem): PlatformSignal[] {
  const { os, status } = item;
  if (status !== "enough" && status !== "insufficient" && status !== "unknown") return [];
  if (os !== "windows" && os !== "linux") return [];

  const preflight = copyPreflight(os, item.preflight ?? undefined);
  if (!preflight || preflight.space !== status) return [];

  const signals: PlatformSignal[] = [];
  if (os === "windows" && "install" in preflight) {
    const { install, service, tray, session } = preflight;
    if (install === "user" && service === "not-applicable") signals.push("userInstall");
    if (install === "system" && (service === "stopped" || service === "missing")) signals.push("service");
    if (tray === "stopped") signals.push("tray");
    if (session === "signed-out") signals.push("signedOut");
  } else if (os === "linux" && "capture" in preflight) {
    const { session, capture, input } = preflight;
    if (session === "wayland" && capture === "approval-required") signals.push("portalCapture");
    if (session === "wayland" && input === "approval-required") signals.push("portalInput");
    if (capture === "blocked" || input === "blocked") signals.push("blocked");
    if (session === "headless") signals.push("headless");
  }
  return signals;
}
