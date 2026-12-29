import { readGuestReceipt } from "./guest-actions.ts";
import type { GuestAction, GuestReceipt } from "./guest-actions.ts";
import type { GuestFrame } from "./guest-view.ts";

export async function requestGuestAction(
  kind: GuestAction | "status", frame: GuestFrame, signal: AbortSignal,
  send: typeof fetch = fetch,
): Promise<GuestReceipt | undefined> {
  if (signal.aborted) return;
  try {
    const response = await send("/api/guest-view/action", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fixture-Revision": String(frame.revision) },
      body: JSON.stringify({ kind, sequence: frame.sequence }),
      credentials: "omit", cache: "no-store", redirect: "error", mode: "same-origin",
      referrerPolicy: "no-referrer", signal,
    });
    if (response.status !== 200 || response.headers.get("X-Fixture-Revision") !== String(frame.revision)) return;
    const body: unknown = await response.json();
    if (signal.aborted || !body || typeof body !== "object" ||
        Object.keys(body).length !== 2 || !("sequence" in body) ||
        body.sequence !== frame.sequence || !("receipt" in body)) return;
    if (!body.receipt || typeof body.receipt !== "object" || Object.keys(body.receipt).length !== 3) return;
    const receipt = readGuestReceipt(body.receipt);
    if (receipt?.action === (kind === "status" ? "basic-indicator" : kind)) return receipt;
  } catch {
    return;
  }
}
