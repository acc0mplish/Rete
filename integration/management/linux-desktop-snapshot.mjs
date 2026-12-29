import { currentDisplayKey } from './linux-display.mjs';
import {
  hasFields, isSnapshotPath, readPrivateSnapshot, supportsPrivateSnapshots, validSnapshotBinding,
} from './private-snapshot.mjs';

const fileName = 'linux-desktop.json';
const sampleFields = [
  'schemaVersion', 'id', 'generation', 'fingerprint', 'version', 'profile', 'sampledAt',
  'session', 'capturePath', 'capture', 'input', 'sessionId', 'displayKey',
];
const conflictingSources = ['features', 'featureSnapshot', 'frontendManifest', 'hostStream'];
const statuses = new Set(['available', 'blocked', 'unknown']);

export function linuxDesktopSource(config, hostStream) {
  if (!('linuxDesktopSnapshot' in config)) return;
  const path = config.linuxDesktopSnapshot;
  if (!Object.hasOwn(config, 'linuxDesktopSnapshot') || process.platform !== 'linux' ||
      !supportsPrivateSnapshots() || !isSnapshotPath(path, fileName) ||
      !Object.hasOwn(config, 'preflightProbe') || config.preflightProbe == null ||
      !Object.hasOwn(config, 'desktopManifest') || config.desktopManifest == null ||
      hostStream !== undefined || conflictingSources.some((field) => field in config)) {
    throw new Error('Invalid reporter configuration');
  }
  return path;
}

function validStatus(status, capturePath) {
  return statuses.has(status) || (capturePath === 'portal' && status === 'approval-required');
}

export function currentLinuxDesktop(sample) {
  if (process.platform !== 'linux' || !hasFields(sample, sampleFields) ||
      sample.schemaVersion !== 1 || sample.profile !== 'full' || !validSnapshotBinding(sample) ||
      typeof sample.version !== 'string' || sample.version.length === 0) return;

  const { sampledAt, session, sessionId, displayKey, capturePath, capture, input } = sample;
  if (!Number.isSafeInteger(sampledAt) || sampledAt <= 0 ||
      session !== process.env.XDG_SESSION_TYPE || typeof sessionId !== 'string' ||
      sessionId.length < 1 || sessionId.length > 64 || /[^a-zA-Z0-9_-]/.test(sessionId) ||
      sessionId !== process.env.XDG_SESSION_ID || typeof displayKey !== 'string') return;

  const validPath = (session === 'x11' && capturePath === 'x11') ||
    (session === 'wayland' && (capturePath === 'wlr' || capturePath === 'portal'));
  if (!validPath || !validStatus(capture, capturePath) || !validStatus(input, capturePath)) return;
  try {
    if (currentDisplayKey(session) !== displayKey) return;
  } catch {
    return undefined;
  }
  const age = Date.now() - sampledAt;
  if (!(age >= 0 && age < 30_000)) return;

  const result = { preflight: { session, capturePath, capture, input } };
  const restrictive = (status) => status === 'blocked' || status === 'approval-required';
  if (capture === 'available' && input === 'available') {
    result.features = { profile: 'full', modules: { 'core.host': 'available' } };
  } else if (restrictive(capture) || restrictive(input)) {
    result.features = { profile: 'full', modules: { 'core.host': 'permission-required' } };
  }
  return result;
}

export async function readLinuxDesktopSnapshot(path, binding) {
  if (path === undefined || process.platform !== 'linux') return;
  try {
    if (!validSnapshotBinding(binding) || typeof binding.version !== 'string' || binding.version.length === 0) return;
    const sample = await readPrivateSnapshot(path, fileName, sampleFields.length, 'Invalid Linux desktop snapshot');
    if (!sample || sample.id !== binding.id || sample.generation !== binding.generation ||
        sample.fingerprint !== binding.fingerprint || sample.version !== binding.version) return;
    if (currentLinuxDesktop(sample)) return Object.freeze(sample);
  } catch {
    return undefined;
  }
}
