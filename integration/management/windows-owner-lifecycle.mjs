import { sendReport } from './report-ack.mjs';
import { isOperationId } from './registry/receipts.mjs';
import { isDeviceId } from './registry/validation.mjs';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

const bindingKeys = ['installation', 'organizationId', 'id', 'generation', 'scope'];
const eventKeys = ['kind', 'binding', 'expectedRevision', 'mode', 'service', 'session'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, keys) => keys.every(key => Object.hasOwn(value, key));
const only = (value, keys) => Object.keys(value).every(key => keys.includes(key));

function validBinding(binding) {
  return record(binding) && own(binding, bindingKeys) &&
    Object.keys(binding).length === bindingKeys.length &&
    isOperationId(binding.installation) && isDeviceId(binding.organizationId) &&
    isDeviceId(binding.id) && Number.isSafeInteger(binding.generation) &&
    binding.generation > 0 && ['system', 'user'].includes(binding.scope);
}

function parseService(service, mode) {
  if (service === null) {
    return mode === 'system'
      ? { failure: ['ambiguous', 'service-required'] }
      : { active: false };
  }
  if (!record(service) || typeof service.active !== 'boolean' ||
      !only(service, ['active', 'instance']) ||
      (Object.hasOwn(service, 'instance') && !isOperationId(service.instance)) ||
      (service.active && !isOperationId(service.instance))) {
    return { failure: ['invalid', 'service'] };
  }
  if (service.active && mode === 'user') {
    return { failure: ['ambiguous', 'service-in-user-mode'] };
  }
  return service;
}

function parseSession(session, mode) {
  if (session === null) {
    return mode === 'user'
      ? { failure: ['ambiguous', 'session-required'] }
      : { active: false };
  }
  if (!record(session) || typeof session.active !== 'boolean' ||
      !only(session, ['active', 'sessionId', 'instance']) ||
      (Object.hasOwn(session, 'sessionId') && !isOperationId(session.sessionId)) ||
      (Object.hasOwn(session, 'instance') && !isOperationId(session.instance)) ||
      (session.active &&
        (!isOperationId(session.sessionId) || !isOperationId(session.instance)))) {
    return { failure: ['invalid', 'session'] };
  }
  return session;
}

function parseEvent(event) {
  if (!record(event) || !own(event, eventKeys) ||
      Object.keys(event).length !== eventKeys.length ||
      event.kind !== 'lifecycle' || !validBinding(event.binding) ||
      !(event.expectedRevision === null || isOperationId(event.expectedRevision)) ||
      !['system', 'user'].includes(event.mode)) {
    return { failure: ['invalid', 'event'] };
  }
  if (event.mode !== event.binding.scope) {
    return { failure: ['ambiguous', 'mode-mismatch'] };
  }
  const service = parseService(event.service, event.mode);
  if (service.failure) return service;
  const session = parseSession(event.session, event.mode);
  if (session.failure) return session;
  if (event.mode === 'system') {
    return service.active
      ? { binding: event.binding, candidate: { role: 'service', instance: service.instance } }
      : { binding: event.binding, candidate: null };
  }
  return session.active
    ? { binding: event.binding, candidate: { role: 'tray', instance: session.instance } }
    : { binding: event.binding, candidate: null };
}

export function openWindowsLifecycleState(path) {
  return openWindowsReporterState(path);
}

// Applies one trusted lifecycle observation using only the existing ownership CAS.
export function applyWindowsLifecycleEvent(ownership, event) {
  const parsed = parseEvent(event);
  if (parsed.failure) return { state: parsed.failure[0], reason: parsed.failure[1] };
  const binding = { ...parsed.binding };
  const expectedRevision = event.expectedRevision;
  const current = ownership.revision(binding.installation);
  if (current !== expectedRevision) {
    return {
      state: 'stale', binding, expectedRevision, revision: current,
    };
  }
  let revision;
  try {
    if (current !== null) {
      const generation = ownership.generationAt?.(binding.installation, current);
      if (!Number.isSafeInteger(generation) || generation < 1) return { state: 'conflict', binding };
      if (binding.generation < generation) {
        return { state: 'stale', binding, expectedRevision, revision: current };
      }
    }
    revision = ownership.setOwner(binding, expectedRevision, parsed.candidate);
  } catch {
    return { state: 'invalid', reason: 'owner-update' };
  }
  if (revision === null) {
    const latest = ownership.revision(binding.installation);
    return latest === expectedRevision
      ? { state: 'conflict', binding }
      : { state: 'stale', binding, expectedRevision, revision: latest };
  }
  if (parsed.candidate === null) return { state: 'cleared', binding, revision };
  return { state: 'selected', binding, candidate: parsed.candidate, revision };
}

// Runs the existing reporter callbacks only for the owner selected by this event.
export async function runWindowsLifecycleReporter(ownership, event, callbacks) {
  const result = applyWindowsLifecycleEvent(ownership, event);
  if (result.state !== 'selected') return result;
  const options = { ...callbacks };
  // Only the built-in transport starts its write synchronously without an admission hook.
  if (typeof options.sendWithAdmission !== 'function' &&
      !(options.sendWithAdmission == null && options.send === sendReport)) {
    throw new TypeError('Windows lifecycle requires sendWithAdmission or sendReport');
  }
  const outcome = await runWindowsReporter({
    ...options, ownership, binding: result.binding,
    revision: result.revision, candidate: result.candidate,
  });
  return { ...result, outcome };
}
