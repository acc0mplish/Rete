import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

const reference = [
  'system,NATIVE,1,1',
  'system,NATIVE,1,3',
  'system,NATIVE,0,3',
  'user,NATIVE,2,1',
  'user,NATIVE,0,1',
  'user,NATIVE,3,1',
].join('\n') + '\n';

export function nativeObservations(path = process.env.RETE_WINDOWS_NATIVE_FIXTURE) {
  let source = reference;
  if (path !== undefined) {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new TypeError('Expected a regular native fixture file');
      const bytes = Buffer.alloc(257);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length > 256) throw new RangeError('Native fixture exceeds 256 bytes');
      source = bytes.toString('utf8', 0, length);
    } finally {
      closeSync(fd);
    }
  }

  if (source !== reference) throw new Error('Unexpected native fixture observations');
  return source.trimEnd().split('\n').map(line => {
    const [scope, , instance, generation] = line.split(',');
    return { scope, instance: Number(instance), generation: Number(generation) };
  });
}

function token(instance) {
  return `00000000-0000-4000-8000-${String(instance).padStart(12, '0')}`;
}

// Only this synthetic adapter attaches an approved binding and a CAS revision.
export function lifecycleEvent(observation, binding, expectedRevision) {
  const { scope, instance } = observation;
  const active = instance !== 0;
  const subject = active ? { active, instance: token(instance) } : { active };
  return {
    kind: 'lifecycle', binding, expectedRevision, mode: scope,
    service: scope === 'system' ? subject : null,
    session: scope === 'user' ? {
      ...subject, ...(active ? { sessionId: token(instance + 10) } : {}),
    } : null,
  };
}
