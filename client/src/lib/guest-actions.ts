export const guestActions = ["basic-indicator", "device", "file", "shell"] as const;
export type GuestAction = typeof guestActions[number];

type Denial = "binding-stale" | "approval-required" | "outside-web-grade" | "unknown-action";
export type GuestReceipt = Readonly<
  | { action: "basic-indicator"; decision: "allow"; reason: "approved" }
  | { action: GuestAction | "unknown"; decision: "deny"; reason: Denial }
>;

export function readGuestReceipt(value: unknown): GuestReceipt | undefined {
  if (!value || typeof value !== "object") return;
  const { action, decision, reason } = value as Record<string, unknown>;
  const known = guestActions.find(kind => kind === action);
  if (!known && action !== "unknown") return;
  if (decision === "allow" && action === "basic-indicator" && reason === "approved") {
    return { action, decision, reason };
  }
  if (decision !== "deny") return;
  if (reason === "binding-stale" ||
      (reason === "approval-required" && action === "basic-indicator") ||
      (reason === "outside-web-grade" && known && known !== "basic-indicator") ||
      (reason === "unknown-action" && action === "unknown")) {
    return { action: known ?? "unknown", decision, reason };
  }
}
