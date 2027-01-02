import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { validDeviceDepartments } from '../registry/device-department.mjs'
import { validEnrollmentCandidates } from '../registry/enrollment-review.mjs';
import { validMemberTeams } from '../registry/member-teams.mjs';
import { validOrganizationInput } from '../registry/organization-input.mjs';
import { validateOutages } from '../registry/outages.mjs';
import { validRelayPool } from '../registry/relay-observation-input.mjs';
import { parseTrustRollout } from '../registry/trust-rollout-config.mjs';
import { hasDuplicateJsonKeys, validPlannedAssets, validVersionTargets } from '../registry/validation.mjs';
import { validateServiceReaders } from './service-readers.mjs';

export const validId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
export const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const port = value => positiveInteger(value) && value <= 65535;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function requireField(condition, field) {
  if (!condition) throw new Error(`Invalid configuration: ${field}`);
}

export function requireAdminMfa(settings) {
  if (!Object.hasOwn(settings, 'requireAdminMfa')) return false;
  const value = settings.requireAdminMfa;
  requireField(typeof value === 'boolean', 'oidc.requireAdminMfa');
  return value;
}

function httpsUrl(value, field) {
  // Check raw syntax before URL can repair slashes or discard empty credentials.
  requireField(nonempty(value) && !/[\s\\?#\x00-\x1f\x7f]/.test(value), field);
  const authority = /^https:\/\/([^/]+)/i.exec(value)?.[1];
  requireField(authority && !authority.includes('@') && !authority.endsWith(':'), field);
  const path = value.slice('https://'.length + authority.length);
  requireField(/^(?:[a-z0-9._~!$&'()*+,;=:@/-]|%[a-f0-9]{2})*$/i.test(path), field);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Invalid configuration: ${field}`);
  }
  requireField(url.port !== '0', field);
  const hostname = url.hostname.replace(/\.$/, '');
  requireField(hostname.startsWith('[') || (hostname.length <= 253 &&
    hostname.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))), field);
  return url;
}

function pathField(value, field) {
  requireField(typeof value === 'string' && isAbsolute(value) && !value.includes('\0'), field);
}

function unique(set, value, field) {
  requireField(!set.has(value), field);
  set.add(value);
}

export function validateConfig(config) {
  requireField(object(config), 'root');
  requireField(!Object.hasOwn(config, 'developmentEnrollmentCodes') ||
    typeof config.developmentEnrollmentCodes === 'boolean', 'developmentEnrollmentCodes');
  requireField(validVersionTargets(config.versionTargets), 'versionTargets');
  const origin = httpsUrl(config.origin, 'origin');
  const browserPort = Number(origin.port || 443);
  requireField(origin.hostname === 'console.localhost' && config.origin === origin.origin, 'origin');
  requireField(port(config.reportPort) && config.reportPort !== browserPort, 'reportPort');

  requireField(object(config.tls), 'tls');
  for (const field of ['cert', 'key', 'deviceCa']) pathField(config.tls[field], `tls.${field}`);
  pathField(config.db, 'db');
  pathField(config.ui, 'ui');

  requireField(object(config.oidc), 'oidc');
  requireAdminMfa(config.oidc);
  const issuer = httpsUrl(config.oidc.issuer, 'oidc.issuer');
  requireField(issuer.hostname.replace(/\.$/, '') !== origin.hostname, 'oidc.issuer');
  requireField(nonempty(config.oidc.clientId) && nonempty(config.oidc.clientSecret), 'oidc credentials');
  pathField(config.oidc.ca, 'oidc.ca');

  requireField(validOrganizationInput(config) && nonempty(config.organization.label), 'organization');
  const trustRollout = parseTrustRollout(config);

  requireField(Array.isArray(config.sites), 'sites');
  const siteIds = new Set();
  for (const site of config.sites) {
    requireField(object(site) && nonempty(site.id) && nonempty(site.label), 'sites');
    unique(siteIds, site.id, 'site ID');
  }
  validateOutages(config.collectionOutages, siteIds);
  validateServiceReaders(config.serviceReaders, config.organization.id, siteIds, validId);

  requireField(Array.isArray(config.members), 'members');
  const memberIds = new Set();
  const subjects = new Set();
  for (const member of config.members) {
    requireField(object(member) && member.issuer === config.oidc.issuer &&
      nonempty(member.subject) && validId(member.id) && nonempty(member.label) &&
      ['admin', 'viewer'].includes(member.role) && Array.isArray(member.sites), 'members');
    requireField(member.sites.every(site => siteIds.has(site)) &&
      new Set(member.sites).size === member.sites.length, 'member sites');
    unique(memberIds, member.id, 'member ID');
    unique(subjects, member.subject, 'member subject');
  }
  requireField(validMemberTeams(config.memberTeams, memberIds, validId), 'memberTeams');

  requireField(Array.isArray(config.devices), 'devices');
  const deviceIds = new Set();
  const fingerprints = new Set();
  for (const device of config.devices) {
    requireField(object(device) && validId(device.id) && nonempty(device.name) &&
      siteIds.has(device.site) && positiveInteger(device.generation) &&
      typeof device.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(device.fingerprint), 'devices');
    requireField(!Object.hasOwn(device, 'relayPool') || validRelayPool(device.relayPool), 'devices.relayPool');
    unique(deviceIds, device.id, 'device ID');
    unique(fingerprints, device.fingerprint, 'device fingerprint');
  }
  requireField(validDeviceDepartments(config.devices, validId), 'devices.department');
  requireField(validPlannedAssets(config.plannedAssets, siteIds, deviceIds), 'plannedAssets');
  requireField(validEnrollmentCandidates(config.enrollmentCandidates, config.plannedAssets), 'enrollmentCandidates');

  return {
    ...(trustRollout === undefined ? {} : { trustRollout }),
    browserPort,
    browserHost: origin.host,
    reportHost: new URL(`https://127.0.0.1:${config.reportPort}`).host,
  };
}

export async function readConfig(path) {
  const file = await open(path, 'r');
  try {
    const info = await file.stat();
    requireField(info.isFile() && (info.mode & 0o077) === 0 &&
      info.uid === process.getuid(), 'config file permissions');
    const maxBytes = 1024 * 1024;
    requireField(info.size <= maxBytes, 'config file size');
    const bytes = await file.readFile().catch(() => {
      throw new Error('Invalid configuration: JSON');
    });
    requireField(bytes.length <= maxBytes, 'config file size');
    let config;
    try {
      const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      config = JSON.parse(source);
      requireField(!hasDuplicateJsonKeys(source), 'JSON');
    } catch {
      throw new Error('Invalid configuration: JSON');
    }
    validateConfig(config);
    return config;
  } finally {
    await file.close();
  }
}

export async function resolveUi(path) {
  const root = await realpath(path);
  const index = join(root, 'index.html');
  requireField(await realpath(index) === index && (await stat(index)).isFile(), 'ui index');
  return root;
}
