import { createElement } from "react";
import { createRoot } from "react-dom/client";
import ProtectionState from "../../src/components/ProtectionState";
import "../../src/components/management/klic.css";
import { createLocalProtection } from "../../src/lib/local-protection";
import { createProtectionSession } from "../../src/lib/protection-session";

const adapter = createLocalProtection();
let requestId;
const session = createProtectionSession({
  ...adapter,
  request() {
    requestId = adapter.request();
    return requestId;
  },
});

let ticket;
window.protectionFixture = {
  reply: (kind) => session.signal(requestId, kind, "confirmed"),
  acknowledge: (resource) => session.acknowledgeRelease(requestId, resource),
  enqueue: () => Boolean(ticket = session.enqueueSensitiveAction(requestId)),
  deliver: () => session.deliverSensitiveAction(requestId, ticket),
  allowLock: () => session.setExitLockConditions(true, true),
  invalidate(reason) {
    if (reason === "revoked") session.revoke();
    if (reason === "unsupported") session.signal(requestId, "input", "unsupported");
    if (reason === "expired") session.expire(requestId);
  },
  resources: adapter.getResources,
  snapshot: session.getSnapshot,
};

createRoot(document.getElementById("root")).render(createElement(ProtectionState, { session }));
