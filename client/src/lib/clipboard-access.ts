export const clipboardTypes = ["text", "image", "file"] as const;
export const clipboardDirections = ["to-host", "to-controller"] as const;

export type ClipboardType = (typeof clipboardTypes)[number];
export type ClipboardDirection = (typeof clipboardDirections)[number];
export type ClipboardPlatform = "web" | "android-host" | "android-controller";
export type ClipboardMethod = "text-sync" | "send-text" | "receive-text" |
  "paste-files" | "download-files" | "share-files" | "save-files";

export type ClipboardScope = Readonly<{
  sessionId: string;
  targetId: string;
  generation: number;
  approvalGeneration?: number;
}>;

export type ClipboardRoute = Readonly<{
  scope: ClipboardScope;
  type: ClipboardType;
  direction: ClipboardDirection;
}>;

type Cells<T> = Readonly<Partial<Record<ClipboardType, Readonly<Partial<Record<ClipboardDirection, T>>>>>>;

export type ClipboardAccessState = Readonly<{
  scope: ClipboardScope;
  platform: ClipboardPlatform;
  active: boolean;
  consent: boolean;
  capabilities: Cells<boolean>;
  policy: Cells<boolean>;
}>;

export type ClipboardDecision =
  | { status: "allowed"; method: ClipboardMethod }
  | { status: "unavailable" | "denied" };

const web: Cells<ClipboardMethod> = {
  text: { "to-host": "text-sync", "to-controller": "text-sync" },
  file: { "to-host": "paste-files", "to-controller": "download-files" },
};

// Android host background reads are unavailable. Outgoing Android controller
// text and files have explicit UI actions. File shares and saves are distinct
// from clipboard sync. Android host files have no registered module capability.
const androidHost: Cells<ClipboardMethod> = { text: { "to-host": "receive-text" } };
const androidController: Cells<ClipboardMethod> = {
  text: { "to-host": "send-text", "to-controller": "receive-text" },
  file: { "to-host": "share-files", "to-controller": "save-files" },
};

export function sameClipboardScope(a: ClipboardScope, b: ClipboardScope): boolean {
  return a.sessionId === b.sessionId && a.targetId === b.targetId && a.generation === b.generation &&
    a.approvalGeneration === b.approvalGeneration;
}

export function clipboardDecision(
  state: ClipboardAccessState | undefined,
  type: ClipboardType,
  direction: ClipboardDirection,
): ClipboardDecision {
  if (!clipboardTypes.includes(type) || !clipboardDirections.includes(direction)) {
    return { status: "unavailable" };
  }
  const methods = state?.platform === "web" ? web
    : state?.platform === "android-host" ? androidHost
    : state?.platform === "android-controller" ? androidController : undefined;
  const method = methods?.[type]?.[direction];
  if (!state || !method || typeof state.scope.sessionId !== "string" || !state.scope.sessionId ||
      typeof state.scope.targetId !== "string" || !state.scope.targetId ||
      !Number.isSafeInteger(state.scope.generation) || state.scope.generation < 0 ||
      (state.scope.approvalGeneration !== undefined &&
        (!Number.isSafeInteger(state.scope.approvalGeneration) || state.scope.approvalGeneration < 0)) ||
      state.capabilities[type]?.[direction] !== true) {
    return { status: "unavailable" };
  }
  const permission = state.policy[type]?.[direction];
  if (state.active !== true || state.consent !== true || permission === false) {
    return { status: "denied" };
  }
  return permission === true ? { status: "allowed", method } : { status: "unavailable" };
}
