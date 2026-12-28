const responseLimit = 4096;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const statesWithoutSequence = new Set(['initial', 'behind', 'suspended']);
const statesWithSequence = new Set(['current', 'ahead', 'behind', 'suspended']);

export function parseReadinessReply(bytes, localSequence) {
  try {
    if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > responseLimit) {
      throw new Error();
    }
    if (localSequence !== null &&
        (!Number.isSafeInteger(localSequence) || localSequence <= 0 || localSequence >= Number.MAX_SAFE_INTEGER)) {
      throw new Error();
    }

    // The decoder preserves a BOM so JSON.parse rejects it.
    const body = decoder.decode(bytes);
    const reply = JSON.parse(body);
    if (reply === null || typeof reply !== 'object' || Array.isArray(reply) ||
        Object.keys(reply).length !== 3 || !Object.hasOwn(reply, 'state') ||
        !Object.hasOwn(reply, 'hasReport') || !Object.hasOwn(reply, 'collectionOutage')) {
      throw new Error();
    }

    const { state, hasReport, collectionOutage } = reply;
    const states = localSequence === null ? statesWithoutSequence : statesWithSequence;
    if (!states.has(state) || typeof hasReport !== 'boolean' || typeof collectionOutage !== 'boolean' ||
        (state === 'initial' && hasReport)) {
      throw new Error();
    }

    // Count separators in the original text because JSON.parse collapses duplicate keys.
    const memberCount = body.match(/"(?:[^"\\]|\\.)*"|:/gs)?.filter(token => token === ':').length;
    if (memberCount !== 3) throw new Error();

    return { state, hasReport, collectionOutage };
  } catch {
    throw new Error('Invalid readiness response');
  }
}
