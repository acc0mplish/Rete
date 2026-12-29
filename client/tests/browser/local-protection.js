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

window.protectionFixture = {
  reply: (kind, signal = "confirmed") => session.signal(requestId, kind, signal),
  release: (resource) => session.acknowledgeRelease(requestId, resource),
  resources: adapter.getResources,
  snapshot: session.getSnapshot,
  allowLock: () => session.setExitLockConditions(true, true),
};

createRoot(document.getElementById("root")).render(createElement(ProtectionState, { session }));
