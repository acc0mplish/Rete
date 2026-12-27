const SESSION_CHANNEL = "rete-management-session";

type SessionSignal = "logout" | "sign-in";
export type ConsoleIdentity = { revision: string; scopeRevision: string };

export function compareLogoutSession(
  target: ConsoleIdentity, current: ConsoleIdentity | null, status?: number,
): "signed-out" | "changed" | "same" | "unknown" {
  if (!current) return status === 401 ? "signed-out" : "unknown";
  return current.revision === target.revision && current.scopeRevision === target.scopeRevision
    ? "same" : "changed";
}

export function openSessionChannel(
  onSignal: (signal: SessionSignal) => void,
  connect: () => EventTarget & Pick<BroadcastChannel, "postMessage" | "close"> =
    () => new BroadcastChannel(SESSION_CHANNEL),
) {
  let channel: ReturnType<typeof connect> | undefined;
  const close = () => {
    const current = channel;
    channel = undefined;
    try {
      current?.close();
    } catch {
      // Browser lifecycle checks remain available.
    }
  };
  try {
    channel = connect();
    channel.addEventListener("message", (event: Event) => {
      const { data } = event as MessageEvent;
      if (channel && (data === "logout" || data === "sign-in")) onSignal(data);
    });
  } catch {
    close();
  }
  return {
    close,
    send(signal: SessionSignal) {
      try {
        channel?.postMessage(signal);
      } catch {
        close();
      }
    },
  };
}
