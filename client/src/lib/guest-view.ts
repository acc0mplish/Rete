export const GUEST_VIEW_ORIGIN = "https://rete-room-guest-fixture.invalid";

export type GuestFrame = {
  status: "frame";
  revision: number;
  sequence: number;
  column: number;
  row: number;
};

type GuestAction = "join" | "frame" | "leave";
type GuestResponse = GuestFrame | { status: "joined"; revision: number } | { status: "left" } | { status: "denied" };
const denied = { status: "denied" } as const;

function boundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export async function requestGuestView(
  action: GuestAction, signal: AbortSignal, expected: number, send: typeof fetch = fetch,
): Promise<GuestResponse> {
  if (signal.aborted || !boundedInteger(expected, 1, Number.MAX_SAFE_INTEGER)) return denied;
  try {
    const response = await send("/api/guest-view", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Fixture-Revision": String(expected) },
      body: JSON.stringify({ action }),
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
      mode: "same-origin",
      referrerPolicy: "no-referrer",
      signal,
    });
    if (response.status !== 200 || signal.aborted) return denied;
    const body: unknown = await response.json();
    if (signal.aborted || !body || typeof body !== "object" || Array.isArray(body)) return denied;

    const { status, sequence, column, row } = body as Record<string, unknown>;
    const revision = Number(response.headers.get("X-Fixture-Revision"));
    if (revision !== expected) return denied;
    const keys = Object.keys(body).length;
    if (keys === 1 && action === "join" && status === "joined") return { status, revision };
    if (keys === 1 && action === "leave" && status === "left") return { status };
    if (keys === 4 && action === "frame" && status === "frame" &&
        boundedInteger(sequence, 1, Number.MAX_SAFE_INTEGER) &&
        boundedInteger(column, 0, 5) && boundedInteger(row, 0, 3)) {
      return { status, sequence, column, row, revision };
    }
  } catch {
    return denied;
  }
  return denied;
}
