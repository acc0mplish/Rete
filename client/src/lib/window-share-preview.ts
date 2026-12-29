import {
  IDLE_SHARE, isRetired,
  queueFrame,
  queueInput,
  readSyntheticWindow,
  reconcileWindow,
  selectWindow,
  startShare,
  stopShare,
  supportForPlatform,
  type SelectionFailure,
  type ShareState,
  type ShareStopReason,
  type SyntheticWindow,
} from "./window-share-guard.ts";

export type WindowSharePreview = Readonly<{
  source: string;
  platform: string;
  supported: boolean;
  windows: readonly SyntheticWindow[];
  share: ShareState;
  failure: SelectionFailure | null;
}>;

export type WindowSharePreviewInput = Readonly<{
  platform?: unknown;
  windows?: unknown;
}>;

function catalogOf(value: unknown): readonly SyntheticWindow[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  const result: SyntheticWindow[] = [];
  for (const item of value) {
    const window = readSyntheticWindow(item);
    if (window) result.push(window);
  }
  return Object.freeze(result);
}

export function createWindowSharePreview(input: WindowSharePreviewInput = {}): WindowSharePreview {
  const platform = typeof input.platform === "string" ? input.platform : "";
  const windows = catalogOf(input.windows);
  return Object.freeze({
    source: JSON.stringify([platform, windows]),
    platform,
    supported: supportForPlatform(platform).supported,
    windows,
    share: IDLE_SHARE,
    failure: null,
  });
}

/** Selection is accepted only from the current synthetic list and only when idle. */
export function selectPreviewWindow(
  state: WindowSharePreview,
  target: unknown,
): WindowSharePreview {
  const result = selectWindow(state.share, state.windows, state.platform, target);
  return Object.freeze({ ...state, share: result.state, failure: result.failure });
}

/** Recheck the catalog first, then start a new epoch in window view. */
export function startPreviewShare(state: WindowSharePreview): WindowSharePreview {
  if (state.share.phase === "sharing" || !state.supported || state.share.target === null) {
    return state;
  }
  const reconciled = reconcileWindow(state.share, state.windows);
  if (reconciled.phase === "stopped") {
    return Object.freeze({ ...state, share: reconciled, failure: null });
  }
  const share = startShare(reconciled, state.platform);
  if (share === reconciled) return state;
  return Object.freeze({ ...state, share, failure: null });
}

export function queuePreviewInput(
  state: WindowSharePreview,
  epoch: number,
  value: unknown,
): WindowSharePreview {
  const share = queueInput(state.share, epoch, value);
  return share === state.share ? state : Object.freeze({ ...state, share });
}

export function queuePreviewFrame(
  state: WindowSharePreview,
  epoch: number,
  value: unknown,
): WindowSharePreview {
  const share = queueFrame(state.share, epoch, value);
  return share === state.share ? state : Object.freeze({ ...state, share });
}

function currentWindows(share: ShareState, windows: readonly SyntheticWindow[]) {
  return Object.freeze(windows.filter(window => !isRetired(share, window)));
}

/** A refreshed list keeps sharing only for the exact same application, window, and generation. */
export function refreshPreviewWindows(
  state: WindowSharePreview,
  windows: unknown,
): WindowSharePreview {
  const catalog = catalogOf(windows);
  const share = reconcileWindow(state.share, catalog);
  return Object.freeze({ ...state, windows: currentWindows(share, catalog), share, failure: null });
}

export function invalidatePreview(
  state: WindowSharePreview,
  reason: ShareStopReason,
): WindowSharePreview {
  const share = stopShare(state.share, reason);
  if (share === state.share) return state;
  return Object.freeze({ ...state, windows: currentWindows(share, state.windows), share, failure: null });
}

// Track parent inputs separately from an explicit list refresh inside the review.
export function syncPreviewProps(state: WindowSharePreview, input: WindowSharePreviewInput): WindowSharePreview {
  const next = createWindowSharePreview(input);
  if (next.source === state.source) return state;
  let share = reconcileWindow(state.share, next.windows);
  // A catalog revision expires approval. Only reconciliation can retire a missing identity.
  if (share.target) share = stopShare({ ...share, target: null }, "replaced");
  return Object.freeze({ ...next, windows: currentWindows(share, next.windows), share });
}

export function restorePreviewPermission(state: WindowSharePreview): WindowSharePreview {
  if (!state.supported || state.share.stopReason !== "permissionRevoked") return state;
  const share = Object.freeze({ ...IDLE_SHARE, retired: state.share.retired, epoch: state.share.epoch + 1, audit: state.share.audit });
  return Object.freeze({ ...state, share, failure: null });
}
