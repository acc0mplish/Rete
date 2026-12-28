import type { BulkPreflightItem } from "./contracts.ts";
import { copyPreflight } from "./preflightCompare.ts";

export const platformSignals = [
  "userInstall", "service", "tray", "signedOut", "portalCapture", "portalInput", "blocked", "headless",
  "macScreenDenied", "macScreenRestart", "macScreenUnknown",
  "macInputDenied", "macInputRestart", "macInputUnknown",
  "winInstallUnknown", "winServiceUnknown", "winTrayUnknown", "winSessionUnknown",
  "linuxSessionUnknown", "linuxCaptureUnknown", "linuxInputUnknown",
] as const;

export type PlatformSignal = (typeof platformSignals)[number];

export function platformSignalsFor(item: BulkPreflightItem): PlatformSignal[] {
  const { os, status } = item;
  if (status !== "enough" && status !== "insufficient" && status !== "unknown") return [];
  if (os !== "windows" && os !== "linux" && os !== "macos") return [];

  const preflight = copyPreflight(os, item.preflight ?? undefined);
  if (!preflight || preflight.space !== status) return [];

  const signals: PlatformSignal[] = [];
  if (os === "windows" && "install" in preflight) {
    const { install, service, tray, session } = preflight;
    if (install === "user" && service === "not-applicable") signals.push("userInstall");
    if (install === "system" && (service === "stopped" || service === "missing")) signals.push("service");
    if (tray === "stopped") signals.push("tray");
    if (session === "signed-out") signals.push("signedOut");
    if (install === "unknown") signals.push("winInstallUnknown");
    if (service === "unknown") signals.push("winServiceUnknown");
    if (tray === "unknown") signals.push("winTrayUnknown");
    if (session === "unknown") signals.push("winSessionUnknown");
  } else if (os === "linux" && "capture" in preflight) {
    const { session, capture, input } = preflight;
    if (session === "wayland" && capture === "approval-required") signals.push("portalCapture");
    if (session === "wayland" && input === "approval-required") signals.push("portalInput");
    if (capture === "blocked" || input === "blocked") signals.push("blocked");
    if (session === "headless") signals.push("headless");
    if (session === "unknown") signals.push("linuxSessionUnknown");
    if (capture === "unknown") signals.push("linuxCaptureUnknown");
    if (input === "unknown") signals.push("linuxInputUnknown");
  } else if (os === "macos" && "screen" in preflight) {
    const { screen, input } = preflight;
    if (screen === "denied") signals.push("macScreenDenied");
    if (screen === "restart-required") signals.push("macScreenRestart");
    if (screen === "unknown") signals.push("macScreenUnknown");
    if (input === "denied") signals.push("macInputDenied");
    if (input === "restart-required") signals.push("macInputRestart");
    if (input === "unknown") signals.push("macInputUnknown");
  }
  return signals;
}

export function hasUnknownPlatformSignal(item: BulkPreflightItem): boolean {
  return platformSignalsFor(item).some((signal) => signal.endsWith("Unknown"));
}
