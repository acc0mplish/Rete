import { createRoot } from "react-dom/client";
import type { ReactNode } from "react";
import SessionChatBoundary from "../../src/components/SessionChatBoundary";
import { loadSessionChatEntry } from "../../src/modules/session-chat-entry";
import type { SessionChatComposeProps } from "../../src/components/SessionChat";
import type { SessionChatAccess } from "../../src/lib/session-chat-policy";

const access: SessionChatAccess = {
  includedInBuild: true, enabled: true, organizationAllows: true, tier: "free",
  localSupportsChat: true, remoteSupportsChat: true,
};

export async function mountSessionChatProfile(
  container: HTMLElement,
  renderCompose: (props: SessionChatComposeProps) => ReactNode,
) {
  const entry = await loadSessionChatEntry?.();
  if (!entry) return null;
  const runtime = entry.createLocalSessionChatRuntime({
    sessionId: "synthetic", hostPeerId: "host", controllerPeerId: "controller",
    hostAccess: access, controllerAccess: access,
  });
  const root = createRoot(container);
  root.render(<>
    <div id="host"><SessionChatBoundary chat={runtime.host} lang="en" renderCompose={renderCompose} /></div>
    <div id="controller"><SessionChatBoundary chat={runtime.controller} lang="ko" renderCompose={renderCompose} /></div>
  </>);
  return {
    setHostAccess(patch: Partial<SessionChatAccess>) { runtime.host.setAccess({ ...access, ...patch }); },
    setControllerAccess(patch: Partial<SessionChatAccess>) {
      runtime.controller.setAccess({ ...access, ...patch });
    },
    close() { runtime.close(); root.unmount(); },
  };
}
