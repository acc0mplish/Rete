import {
  clipboardDecision, sameClipboardScope,
  type ClipboardMethod, type ClipboardRoute,
} from "./clipboard-access.ts";
import type { ClipboardTransfer } from "./clipboard-transfer.ts";

declare const approvalBrand: unique symbol;
export type ClipboardApproval = Readonly<{
  [approvalBrand]: true;
  readonly sessionId: string;
  check(method: ClipboardMethod, sessionId?: string): void;
}>;

// Capture at offer or user intent, before loading modules or awaiting input.
export function captureClipboardApproval(
  transfer: Pick<ClipboardTransfer, "getSnapshot">,
  route: ClipboardRoute,
): ClipboardApproval | null {
  const snapshot = transfer.getSnapshot();
  if (!snapshot || !sameClipboardScope(snapshot.scope, route.scope)) return null;
  const { type, direction } = route;
  const decision = clipboardDecision(snapshot, type, direction);
  if (decision.status !== "allowed") return null;

  return Object.freeze({
    sessionId: snapshot.scope.sessionId,
    check(method: ClipboardMethod, sessionId?: string) {
      if (transfer.getSnapshot() !== snapshot || method !== decision.method ||
          (sessionId !== undefined && sessionId !== snapshot.scope.sessionId)) {
        throw new DOMException("Clipboard approval is no longer valid", "AbortError");
      }
    },
  }) as ClipboardApproval;
}
