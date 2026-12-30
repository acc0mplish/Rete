import { readFileSync } from 'node:fs';

export const version = JSON.parse(readFileSync(
  new URL('../../../../client/package.json', import.meta.url), 'utf8',
)).version;
export const sampledAt = 1800000000000;
export const binding = {
  installation: 'synthetic-installation', organizationId: 'synthetic-org',
  id: 'pc1', generation: 1, scope: 'system',
};
export const preflight = {
  arch: 'arm64', space: 'insufficient', requiredMiB: 321,
  install: 'unknown', service: 'unknown', tray: 'unknown', session: 'unknown',
};
export const body = { id: binding.id, generation: binding.generation, os: 'windows', version, preflight };
export const checks = { install: 'system', service: 'running', tray: 'unknown', session: 'unknown' };
export const specimen = {
  schemaVersion: 1, id: binding.id, generation: binding.generation, os: 'windows',
  profile: 'full', version, sampledAt, checks,
};
export const encode = value => Buffer.from(JSON.stringify(value) + '\n', 'utf8');
