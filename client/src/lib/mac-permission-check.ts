import { parseMacPermissionResult, type MacPermissionResult } from "./macPermissionDelta.ts";

export type MacPermissionCheckOptions = {
  signal?: AbortSignal;
};

type Ticket = {
  settle: (result: MacPermissionResult | null) => void;
};

// macOS exposes one process-wide consent state, so only the newest check may publish.
let activeCheck: Ticket | undefined;

export function checkMacPermissions(
  invoke: (cmd: string, args: Record<string, unknown>) => Promise<unknown>,
  options: MacPermissionCheckOptions = {},
): Promise<MacPermissionResult | null> {
  const signal = options.signal;
  let resolveTicket!: (result: MacPermissionResult | null) => void;
  let settled = false;
  let abort: (() => void) | undefined;
  const result = new Promise<MacPermissionResult | null>((resolve) => {
    resolveTicket = resolve;
  });

  const finish = (value: MacPermissionResult | null) => {
    if (settled) return;
    settled = true;
    if (abort) signal?.removeEventListener("abort", abort);
    if (activeCheck === ticket) activeCheck = undefined;
    resolveTicket(value);
  };
  const ticket: Ticket = { settle: finish };
  const previous = activeCheck;
  activeCheck = ticket;
  previous?.settle(null);

  if (signal?.aborted) {
    finish(null);
    return result;
  }
  if (signal) {
    abort = () => finish(null);
    signal.addEventListener("abort", abort, { once: true });
  }

  void (async () => {
    try {
      const reply = await invoke("host_state", { permissionCheck: true });
      if (!settled) finish(parseMacPermissionResult(reply));
    } catch {
      finish(null);
    }
  })();

  return result;
}
