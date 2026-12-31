import { createLocalSessionChatPortRuntime } from "./session-chat-runtime.ts";
import type { LocalSessionChatPortOptions } from "./session-chat-runtime.ts";
import type { SessionChat } from "./session-chat.ts";

export type SessionChatSurfaceSnapshot =
  | { readonly state: "hidden" | "revoked" }
  | { readonly state: "live"; readonly chat: SessionChat; readonly revision: number };

// The trusted session owner supplies a dedicated port and the current access decision.
export interface SessionChatLiveBinding {
  getSnapshot(): SessionChatSurfaceSnapshot;
  subscribe(listener: () => void): () => void;
  mount(page: Window): () => void;
}

export function createSessionChatSurface() {
  const listeners = new Set<() => void>();
  let snapshot: SessionChatSurfaceSnapshot = { state: "hidden" };
  let current: { chat: ReturnType<typeof createLocalSessionChatPortRuntime>; detach: () => void } | undefined;
  let revision = 0;
  let mounts = 0;

  function publish(next: SessionChatSurfaceSnapshot) {
    if (snapshot.state === next.state && next.state !== "live") return;
    snapshot = next;
    for (const listener of listeners) listener();
  }

  function disconnect() {
    const previous = current;
    current = undefined;
    previous?.detach();
    previous?.chat.close();
    publish({ state: "hidden" });
  }

  const binding: SessionChatLiveBinding = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    mount(page) {
      mounts++;
      const onHide = () => disconnect();
      page.addEventListener("pagehide", onHide);
      return () => {
        page.removeEventListener("pagehide", onHide);
        if (--mounts === 0) {
          // React can immediately remount effects in StrictMode.
          queueMicrotask(() => { if (mounts === 0) disconnect(); });
        }
      };
    },
  };

  return {
    binding,
    replace(options: LocalSessionChatPortOptions) {
      disconnect();
      const chat = createLocalSessionChatPortRuntime(options);
      const scope = ++revision;
      let wasLive = false;
      const sync = () => {
        if (current?.chat !== chat) return;
        if (chat.getSnapshot().available) {
          if (wasLive) return;
          wasLive = true;
          publish({ state: "live", chat, revision: scope });
        } else if (wasLive) {
          // A withdrawn approval closes its port, so this identity is terminal
          // until a fresh port replaces it. Release the chat and its
          // subscription immediately instead of retaining the old history.
          const previous = current;
          current = undefined;
          previous?.detach();
          chat.close();
          publish({ state: "revoked" });
        }
      };
      current = { chat, detach: chat.subscribe(sync) };
      sync();
      return {
        setAccess: chat.setAccess,
        setApproved: chat.setApproved,
      };
    },
    disconnect,
  };
}
