import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const utcMillis = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const positive = value => Number.isSafeInteger(value) && value > 0;
const fields = ['id', 'generation', 'sequence', 'requestId', 'operationId', 'attempt', 'expiresAt'];
const nextPhase = { starting: 'sending', sending: 'accepted' };

export function validateRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record) ||
      Reflect.ownKeys(record).length !== fields.length ||
      !fields.every(field => Object.hasOwn(record, field))) {
    throw new Error('Invalid watch journal record');
  }
  const { id, generation, sequence, requestId, operationId, attempt, expiresAt } = record;
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
      !positive(generation) || !positive(sequence) || !positive(attempt) || attempt > 3 ||
      typeof requestId !== 'string' || !uuidV4.test(requestId) ||
      typeof operationId !== 'string' || !uuidV4.test(operationId) ||
      typeof expiresAt !== 'string' || !utcMillis.test(expiresAt) ||
      !Number.isFinite(Date.parse(expiresAt)) ||
      new Date(expiresAt).toISOString() !== expiresAt) {
    throw new Error('Invalid watch journal record');
  }
  return { id, generation, sequence, requestId, operationId, attempt, expiresAt };
}

export async function openWatchJournal(statePath, record) {
  if (typeof process.getuid !== 'function' || process.platform === 'win32') {
    throw new Error('Watch journal requires POSIX');
  }
  if (typeof statePath !== 'string' || !isAbsolute(statePath)) {
    throw new Error('Invalid watch journal state path');
  }
  const entry = validateRecord(record);
  const uid = process.getuid();
  const directory = await open(dirname(statePath),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let file;
  const writePhase = async phase => {
    await file.writeFile(JSON.stringify({ ...entry, phase, recordedAt: new Date().toISOString() }) + '\n');
    await file.sync();
  };

  try {
    try {
      const parent = await directory.stat();
      if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o022) !== 0) {
        throw new Error('Unsafe watch journal directory');
      }
      file = await open(statePath + '.watch-' + entry.operationId + '.jsonl', 'wx', 0o600);
      const info = await file.stat();
      if (!info.isFile() || info.uid !== uid || (info.mode & 0o7777) !== 0o600) {
        throw new Error('Unsafe watch journal file');
      }
      await writePhase('starting');
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch (error) {
    if (file) await file.close();
    if (error.code === 'EEXIST') {
      throw Object.assign(new Error('Watch journal already exists'), { code: 'EEXIST' });
    }
    throw error;
  }

  let phase = 'starting';
  let pending;
  let failed = false;
  let closing;
  return {
    async append(next) {
      if (closing || failed || pending || typeof next !== 'string' || nextPhase[phase] !== next) {
        throw new Error('Invalid watch journal transition');
      }
      pending = writePhase(next);
      try {
        await pending;
        phase = next;
      } catch (error) {
        failed = true;
        throw error;
      } finally {
        pending = undefined;
      }
    },
    async close() {
      closing ??= (async () => {
        if (pending) await pending.catch(() => {});
        await file.close();
      })();
      await closing;
    },
  };
}
