const channelName = "rete.management.team-book.v1";
const message = "invalidate";

type Subscription = { owner: object; listener: () => void };

const subscriptions = new Set<Subscription>();
let sharedChannel: BroadcastChannel | undefined;

function notify(source?: object): void {
  for (const subscription of [...subscriptions]) {
    if (subscription.owner === source || !subscriptions.has(subscription)) continue;
    try {
      subscription.listener();
    } catch {
      // Keep notifying the remaining subscribers.
    }
  }
}

function openChannel(): BroadcastChannel | undefined {
  if (typeof window === "undefined") return;
  try {
    if (typeof BroadcastChannel === "function") return new BroadcastChannel(channelName);
  } catch {
    // Local notifications still work when channel creation fails.
  }
}

function closeChannel(channel: BroadcastChannel): void {
  try {
    channel.close();
  } catch {
    // Channel cleanup must not interrupt the caller.
  }
}

export function subscribeTeamBookInvalidation(owner: object, listener: () => void): () => void {
  const subscription = { owner, listener };
  subscriptions.add(subscription);

  if (!sharedChannel) {
    const channel = openChannel();
    if (channel) {
      channel.onmessage = (event) => {
        if (channel === sharedChannel && event.data === message) notify();
      };
      sharedChannel = channel;
    }
  }

  return () => {
    if (!subscriptions.delete(subscription) || subscriptions.size > 0 || !sharedChannel) return;
    const channel = sharedChannel;
    sharedChannel = undefined;
    closeChannel(channel);
  };
}

export function invalidateTeamBooks(source?: object): void {
  notify(source);

  // Sending through the listening channel prevents an echo in this document.
  const temporaryChannel = sharedChannel ? undefined : openChannel();
  const channel = sharedChannel ?? temporaryChannel;
  try {
    channel?.postMessage(message);
  } catch {
    // Local subscribers have already been notified.
  } finally {
    if (temporaryChannel) closeChannel(temporaryChannel);
  }
}
