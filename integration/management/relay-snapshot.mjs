import { validRelayPool } from './registry/relay-observation-input.mjs';
import { hasFields, isSnapshotPath, readPrivateSnapshot, supportsPrivateSnapshots, validSnapshotBinding }
  from './private-snapshot.mjs';

const fileName = 'relay-status.json';
const fileError = 'Invalid relay snapshot';
const sampleFields = ['schemaVersion', 'id', 'generation', 'fingerprint', 'pool', 'status', 'sampledAt'];

export function relaySource(config) {
  if (!('relaySnapshot' in config)) return;
  if (!Object.hasOwn(config, 'relaySnapshot')) throw new Error('Invalid reporter configuration');
  const source = config.relaySnapshot;
  if (!supportsPrivateSnapshots() || !hasFields(source, ['path', 'pool'])) {
    throw new Error('Invalid reporter configuration');
  }
  const { path, pool } = source;
  if (!isSnapshotPath(path, fileName) || !validRelayPool(pool)) {
    throw new Error('Invalid reporter configuration');
  }
  return Object.freeze({ path, pool });
}

export function currentRelayObservation(sample) {
  const { pool, status, sampledAt } = sample ?? {};
  if (!validRelayPool(pool) || (status !== 'failed' && status !== 'ok') ||
      !Number.isSafeInteger(sampledAt) || sampledAt <= 0) return;
  const age = Date.now() - sampledAt;
  if (age >= 0 && age < 30_000) return { pool, status };
}

export async function readRelaySnapshot(source, binding) {
  if (source === undefined) return;
  try {
    const { path, pool } = source;
    const { id, generation, fingerprint } = binding;
    if (!validSnapshotBinding(binding)) return;
    const sample = await readPrivateSnapshot(path, fileName, sampleFields.length, fileError);
    if (!hasFields(sample, sampleFields) || sample.schemaVersion !== 1 ||
        sample.id !== id || sample.generation !== generation || sample.fingerprint !== fingerprint ||
        sample.pool !== pool) return;
    const observation = currentRelayObservation(sample);
    if (observation) return { ...observation, sampledAt: sample.sampledAt };
  } catch {
    return undefined;
  }
}
