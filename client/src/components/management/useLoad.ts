import { useLayoutEffect, useState } from "react";
import type { InventoryResult, LoadState } from "./contracts.ts";

const LOADING = { kind: "loading" } as const;

export function useLoad<T>(
  key: string,
  run: ((signal: AbortSignal) => Promise<InventoryResult<T>>) | null,
  paused = false,
): LoadState<T> {
  const [entry, setEntry] = useState<{
    key: string;
    run: typeof run;
    state: LoadState<T>;
  } | null>(null);
  useLayoutEffect(() => {
    if (paused) return;
    if (!run) {
      setEntry(null);
      return;
    }
    const controller = new AbortController();
    setEntry(previous => previous?.key === key && previous.state.kind === "ready"
      ? { key, run, state: { ...previous.state, refreshing: true } }
      : { key, run, state: LOADING });
    void (async () => {
      let result: InventoryResult<T>;
      try {
        result = await run(controller.signal);
      } catch {
        result = { ok: false, error: { status: 503, code: "unavailable" } };
      }
      if (controller.signal.aborted) return;
      setEntry({
        key,
        run,
        state: result.ok
          ? { kind: "ready", data: result.data, refreshing: false }
          : { kind: "error", error: result.error },
      });
    })();
    return () => controller.abort();
  }, [key, run, paused]);
  if (!run || entry?.key !== key) return LOADING;
  if (entry.run !== run || paused) {
    return entry.state.kind === "ready" ? { ...entry.state, refreshing: true } : LOADING;
  }
  return entry.state;
}
