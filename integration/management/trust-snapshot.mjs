import {
  hasFields, isSnapshotPath, readPrivateSnapshot, supportsPrivateSnapshots, validSnapshotBinding,
} from './private-snapshot.mjs';
import { validTrustObservation } from './registry/trust-rollout-config.mjs';

const fileName = 'org-trust-status.json';
const fileError = 'Invalid trust snapshot';
const organizationPattern = /^[A-Za-z0-9_-]{1,64}$/;
const sourceFields = ['path', 'organizationId', 'revision'];
const observationFields = ['organizationId', 'revision', 'keyId'];
const sampleFields = [
  'schemaVersion', 'id', 'generation', 'fingerprint',
  'organizationId', 'revision', 'keyId', 'sampledAt',
];

function validSource(source) {
  return hasFields(source, sourceFields) &&
    isSnapshotPath(source.path, fileName) &&
    typeof source.organizationId === 'string' && organizationPattern.test(source.organizationId) &&
    Number.isSafeInteger(source.revision) && source.revision > 0;
}

function observationOf(sample) {
  const observation = {
    organizationId: sample.organizationId,
    revision: sample.revision,
    keyId: sample.keyId,
  };
  return validTrustObservation(observation) ? observation : undefined;
}

function current(sampledAt) {
  if (!Number.isSafeInteger(sampledAt) || sampledAt <= 0) return false;
  const age = Date.now() - sampledAt;
  return age >= 0 && age < 30_000;
}

export function trustSource(config) {
  if (!('trustSnapshot' in config)) return;
  if (!Object.hasOwn(config, 'trustSnapshot')) throw new Error('Invalid reporter configuration');
  const source = config.trustSnapshot;
  if (!supportsPrivateSnapshots() || !validSource(source)) {
    throw new Error('Invalid reporter configuration');
  }
  return Object.freeze({
    path: source.path, organizationId: source.organizationId, revision: source.revision,
  });
}

export function currentTrustObservation(sample) {
  if (!hasFields(sample, [...observationFields, 'sampledAt']) || !current(sample.sampledAt)) return;
  return observationOf(sample);
}

export async function readTrustSnapshot(source, binding) {
  if (source === undefined) return;
  try {
    if (!supportsPrivateSnapshots() || !validSource(source) || !validSnapshotBinding(binding)) return;
    const sample = await readPrivateSnapshot(source.path, fileName, sampleFields.length, fileError);
    if (!hasFields(sample, sampleFields) || sample.schemaVersion !== 1 ||
        sample.id !== binding.id || sample.generation !== binding.generation ||
        sample.fingerprint !== binding.fingerprint ||
        sample.organizationId !== source.organizationId || sample.revision !== source.revision ||
        !current(sample.sampledAt)) return;
    const observation = observationOf(sample);
    if (observation) return Object.freeze({ ...observation, sampledAt: sample.sampledAt });
  } catch {
    return undefined;
  }
}
