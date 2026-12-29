import { randomUUID } from 'node:crypto';

const maxLeaseMs = 60_000;

export async function runWatchOnce({
  url, tls, body, state, signal, send, lease, journal, persistSequence,
}) {
  const { sendWatchLease, validWatchReply } = await import('./watch-transport.mjs');
  const requestLease = lease ?? sendWatchLease;
  const { id, generation, sequence } = body;
  const claim = { id, generation, sequence, requestId: randomUUID(), action: 'claim' };
  signal.throwIfAborted();
  const reply = await requestLease(url, tls, claim, signal);
  const claimedAt = performance.now();
  let lastWallTime = Date.now();
  signal.throwIfAborted();
  if (!validWatchReply(reply, 'claim')) throw new Error('Invalid report lease claim');
  if (reply.state === 'idle') return { state: 'idle' };

  const { operationId, attempt, expiresAt } = reply;
  const expiry = Date.parse(expiresAt);
  const remaining = expiry - lastWallTime;
  if (remaining <= 0 || remaining > maxLeaseMs) throw new Error('Invalid report lease deadline');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(remaining)]);
  const checkDeadline = () => {
    deadline.throwIfAborted();
    const wallTime = Date.now();
    if (wallTime < lastWallTime || wallTime >= expiry ||
        performance.now() - claimedAt >= remaining) {
      throw new Error('Report lease expired');
    }
    lastWallTime = wallTime;
  };

  const openJournal = journal ?? (await import('./watch-journal.mjs')).openWatchJournal;
  checkDeadline();
  const record = await openJournal(state, {
    id, generation, sequence, requestId: claim.requestId, operationId, attempt, expiresAt,
  });
  try {
    checkDeadline();
    await persistSequence();
    checkDeadline();
    const started = await requestLease(url, tls, { ...claim, action: 'start', operationId, attempt }, deadline);
    checkDeadline();
    if (!validWatchReply(started, 'start') || started.state !== 'started' ||
        started.operationId !== operationId || started.attempt !== attempt ||
        started.expiresAt !== expiresAt) {
      throw new Error('Report lease start unconfirmed');
    }
    await record.append('sending');
    checkDeadline();
    await send(url, tls, body, deadline);
    checkDeadline();
    await record.append('accepted');
    checkDeadline();
    return { state: 'accepted' };
  } finally {
    await record.close();
  }
}
