import { constants as fsConstants } from 'node:fs';
import { open, statfs } from 'node:fs/promises';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const TARGET_PATH = '/api/management/console/telemetry';
const SOURCE_PATH = '/api/management/reports';
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const PEM_CERT_BEGIN = /-----BEGIN (?:[A-Z]+ )*CERTIFICATE-----/;
const PEM_CERT_END = /-----END (?:[A-Z]+ )*CERTIFICATE-----/;
const PEM_KEY_BEGIN = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/;
const PEM_KEY_END = /-----END (?:[A-Z]+ )*PRIVATE KEY-----/;

const PERMISSION_KEYS = Object.freeze([
  'desktop', 'virtualDisplay', 'window', 'terminal', 'fileTransfer', 'privacy', 'requireOtp',
]);
const ROUTES = new Set(['direct', 'relay']);
const PAIRINGS = new Set(['paired', 'unpaired']);
const AUTHS = new Set(['verified', 'expired', 'pending']);
const ERRORS = new Set(['update-failed', 'policy-mismatch', 'permission-required', 'disk-low']);
const OBSERVATION_KEYS = new Set([
  'sequence', 'observedAt', 'route', 'rttMs', 'pairing', 'auth', 'error', 'appliedVersion',
]);
const RESPONSE_KEYS = ['version', 'permissions'];

const ENDPOINT_KEYS = [
  'endpoint', 'endpointUrl', 'endpoint_url', 'url', 'baseUrl', 'base_url', 'base', 'origin',
  'serverUrl', 'server_url', 'reportUrl', 'report_url', 'targetUrl', 'target_url',
];
const CERT_KEYS = [
  'cert', 'certPath', 'cert_path', 'certFile', 'cert_file', 'certificate', 'certificatePath',
  'certificate_path', 'certificateFile', 'certificate_file', 'clientCert', 'clientCertPath',
  'client_cert', 'client_cert_path', 'clientCertFile', 'client_cert_file', 'clientCertificate',
  'client_certificate',
];
const KEY_KEYS = [
  'key', 'keyPath', 'key_path', 'keyFile', 'key_file', 'privateKey', 'privateKeyPath',
  'privateKeyFile', 'private_key', 'private_key_path', 'private_key_file', 'clientKey',
  'clientKeyPath', 'clientKeyFile', 'client_key', 'client_key_path', 'client_key_file',
  'clientPrivateKey', 'client_private_key',
];
const CA_KEYS = [
  'ca', 'caPath', 'ca_path', 'caFile', 'ca_file', 'caCert', 'caCertPath', 'caCertFile',
  'ca_cert', 'ca_cert_path', 'ca_cert_file', 'caCertificate', 'ca_certificate',
  'rootCa', 'rootCaPath', 'rootCaFile', 'rootCA', 'rootCAPath', 'rootCAFile', 'root_ca',
  'root_ca_path', 'root_ca_file', 'serverCa', 'serverCaPath', 'serverCaFile', 'server_ca',
  'server_ca_path', 'server_ca_file',
];

const MAX_COUNTER = 2_147_483_647;
const MAX_RTT_MS = 600_000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 16 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_MATERIAL_BYTES = 1024 * 1024;
const MAX_PATH_LENGTH = 4096;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export class ConsoleTelemetryError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'ConsoleTelemetryError';
    this.code = code;
    if (Number.isInteger(status)) this.status = status;
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value) || Object.keys(value).length !== keys.length) return false;
  return keys.every(key => Object.hasOwn(value, key));
}

function validCounter(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum && value <= MAX_COUNTER;
}

function validPermissions(value) {
  return hasExactKeys(value, PERMISSION_KEYS) &&
    PERMISSION_KEYS.every(key => typeof value[key] === 'boolean');
}

function permissionObject(value) {
  const permissions = {};
  for (const key of PERMISSION_KEYS) permissions[key] = value[key];
  return permissions;
}

function pickValue(source, keys) {
  if (!isPlainObject(source)) return undefined;
  for (const key of keys) {
    if (Object.hasOwn(source, key) && source[key] !== undefined && source[key] !== null) {
      return source[key];
    }
  }
  return undefined;
}

function pickFromSources(sources, keys) {
  for (const source of sources) {
    const value = pickValue(source, keys);
    if (value !== undefined) return value;
  }
  return undefined;
}

function tlsSources(config) {
  const sources = [];
  const push = value => {
    if (!isPlainObject(value)) return;
    sources.push(value);
    for (const key of ['tls', 'mtls', 'clientTls', 'client_tls']) {
      if (isPlainObject(value[key])) sources.push(value[key]);
    }
  };
  for (const key of ['tls', 'mtls', 'clientTls', 'client_tls', 'security', 'transport', 'client', 'trust']) {
    push(config[key]);
  }
  if (isPlainObject(config.server)) push(config.server);
  if (isPlainObject(config.report)) push(config.report);
  sources.push(config);
  return sources;
}

function endpointCandidate(config) {
  const direct = pickValue(config, ENDPOINT_KEYS);
  if (direct !== undefined) return direct;
  for (const key of ['server', 'report', 'target']) {
    const nested = config[key];
    if (typeof nested === 'string') return nested;
    if (isPlainObject(nested)) {
      const value = pickValue(nested, ENDPOINT_KEYS);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function deviceIdCandidate(config) {
  if (typeof config.device === 'string') {
    const direct = pickValue(config, ['id', 'deviceId', 'device_id']);
    return direct !== undefined ? direct : config.device;
  }
  for (const source of [config, config.device, config.enrollment]) {
    const value = pickValue(source, ['id', 'deviceId', 'device_id']);
    if (value !== undefined) return value;
  }
  return undefined;
}

function generationCandidate(config) {
  for (const source of [
    config, config.device, config.enrollment, config.reportControl, config.report_control,
    config.consoleBinding,
  ]) {
    const value = pickValue(source, ['generation', 'deviceGeneration', 'device_generation']);
    if (value !== undefined) return value;
  }
  return undefined;
}

function parseEndpoint(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) {
    throw new ConsoleTelemetryError('invalid-config');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ConsoleTelemetryError('invalid-config');
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' ||
      url.search !== '' || url.hash !== '' || url.hostname.length === 0) {
    throw new ConsoleTelemetryError('invalid-config');
  }
  if (url.pathname !== '/' && url.pathname !== TARGET_PATH && url.pathname !== `${TARGET_PATH}/` &&
      url.pathname !== SOURCE_PATH) {
    throw new ConsoleTelemetryError('invalid-config');
  }
  let hostname = url.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  if (hostname.length === 0) throw new ConsoleTelemetryError('invalid-config');
  const port = url.port === '' ? 443 : Number(url.port);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ConsoleTelemetryError('invalid-config');
  }
  return { hostname, port };
}

function normalizeConfig(config, baseDir) {
  const endpoint = parseEndpoint(endpointCandidate(config));
  const id = deviceIdCandidate(config);
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw new ConsoleTelemetryError('invalid-config');
  }
  const generation = generationCandidate(config);
  if (!validCounter(generation, 1)) throw new ConsoleTelemetryError('invalid-config');
  const sources = tlsSources(config);
  const cert = pickFromSources(sources, CERT_KEYS);
  const key = pickFromSources(sources, KEY_KEYS);
  const ca = pickFromSources(sources, CA_KEYS);
  if (cert === undefined || key === undefined) throw new ConsoleTelemetryError('invalid-config');

  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const rawTimeout = pickValue(config, ['timeoutMs', 'timeout_ms']);
  if (rawTimeout !== undefined) {
    if (!Number.isSafeInteger(rawTimeout) || rawTimeout < 1 || rawTimeout > MAX_TIMEOUT_MS) {
      throw new ConsoleTelemetryError('invalid-config');
    }
    timeoutMs = rawTimeout;
  }

  let diskPath = '/';
  const rawDisk = pickValue(config, [
    'diskPath', 'disk_path', 'diskRoot', 'disk_root', 'dataDir', 'data_dir', 'storagePath',
    'storage_path', 'rootDir', 'root_dir',
  ]);
  if (rawDisk !== undefined) {
    if (typeof rawDisk !== 'string' || rawDisk.length === 0 ||
        rawDisk.length > MAX_PATH_LENGTH || rawDisk.includes('\0')) {
      throw new ConsoleTelemetryError('invalid-config');
    }
    diskPath = path.resolve(baseDir, rawDisk);
  }
  return {
    id, generation, hostname: endpoint.hostname, port: endpoint.port, cert, key, ca, timeoutMs, diskPath,
  };
}

function normalizeEnum(value, choices) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && choices.has(value)) return value;
  throw new ConsoleTelemetryError('invalid-telemetry');
}

function normalizeObservation(observation) {
  if (!isPlainObject(observation)) throw new ConsoleTelemetryError('invalid-telemetry');
  for (const key of Object.keys(observation)) {
    if (!OBSERVATION_KEYS.has(key)) throw new ConsoleTelemetryError('invalid-telemetry');
  }
  const { sequence, observedAt } = observation;
  const now = Date.now();
  if (!validCounter(sequence, 0)) throw new ConsoleTelemetryError('invalid-telemetry');
  if (!Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      observedAt > now + MAX_FUTURE_MS || observedAt < now - MAX_AGE_MS) {
    throw new ConsoleTelemetryError('invalid-telemetry');
  }
  let rttMs = null;
  if (observation.rttMs !== undefined && observation.rttMs !== null) {
    if (!Number.isSafeInteger(observation.rttMs) || observation.rttMs < 0 ||
        observation.rttMs > MAX_RTT_MS) {
      throw new ConsoleTelemetryError('invalid-telemetry');
    }
    rttMs = observation.rttMs;
  }
  let appliedVersion = null;
  if (observation.appliedVersion !== undefined && observation.appliedVersion !== null) {
    if (!validCounter(observation.appliedVersion, 0)) {
      throw new ConsoleTelemetryError('invalid-telemetry');
    }
    appliedVersion = observation.appliedVersion;
  }
  return {
    sequence,
    observedAt,
    route: normalizeEnum(observation.route, ROUTES),
    rttMs,
    pairing: normalizeEnum(observation.pairing, PAIRINGS),
    auth: normalizeEnum(observation.auth, AUTHS),
    error: normalizeEnum(observation.error, ERRORS),
    appliedVersion,
  };
}

async function readSecureFile(filePath, { privateFile, maxBytes, errorCode }) {
  let handle;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(filePath, flags);
  } catch {
    throw new ConsoleTelemetryError(errorCode);
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.size === 0 || stats.size > maxBytes) {
      throw new ConsoleTelemetryError(errorCode);
    }
    if (typeof process.getuid === 'function' && stats.uid !== process.getuid()) {
      throw new ConsoleTelemetryError(errorCode);
    }
    const forbidden = privateFile ? 0o077 : 0o022;
    if ((stats.mode & forbidden) !== 0) throw new ConsoleTelemetryError(errorCode);
    const buffer = Buffer.alloc(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) throw new ConsoleTelemetryError(errorCode);
    return buffer.subarray(0, offset).toString('utf8');
  } catch (error) {
    if (error instanceof ConsoleTelemetryError) throw error;
    throw new ConsoleTelemetryError(errorCode);
  } finally {
    try {
      await handle.close();
    } catch {
      // The file content was already read or the original error takes precedence.
    }
  }
}

function validatePem(text, kind) {
  const begin = kind === 'key' ? PEM_KEY_BEGIN : PEM_CERT_BEGIN;
  const end = kind === 'key' ? PEM_KEY_END : PEM_CERT_END;
  if (typeof text !== 'string' || !begin.test(text) || !end.test(text)) {
    throw new ConsoleTelemetryError('invalid-tls');
  }
  return text;
}

async function loadMaterial(value, kind, baseDir) {
  if (Array.isArray(value)) {
    if ((kind !== 'ca' && kind !== 'cert') || value.length === 0) {
      throw new ConsoleTelemetryError('invalid-tls');
    }
    const parts = [];
    for (const item of value) parts.push(await loadMaterial(item, kind, baseDir));
    return parts.join('\n');
  }
  if (Buffer.isBuffer(value)) {
    if (value.length === 0 || value.length > MAX_MATERIAL_BYTES) {
      throw new ConsoleTelemetryError('invalid-tls');
    }
    return validatePem(value.toString('utf8'), kind);
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConsoleTelemetryError('invalid-tls');
  }
  if (value.includes('-----BEGIN ')) {
    if (Buffer.byteLength(value, 'utf8') > MAX_MATERIAL_BYTES) {
      throw new ConsoleTelemetryError('invalid-tls');
    }
    return validatePem(value, kind);
  }
  if (value.length > MAX_PATH_LENGTH || value.includes('\0')) {
    throw new ConsoleTelemetryError('invalid-tls');
  }
  const text = await readSecureFile(path.resolve(baseDir, value), {
    privateFile: kind === 'key',
    maxBytes: MAX_MATERIAL_BYTES,
    errorCode: 'invalid-tls',
  });
  return validatePem(text, kind);
}

async function loadTlsMaterial(config, baseDir) {
  const [cert, key] = await Promise.all([
    loadMaterial(config.cert, 'cert', baseDir),
    loadMaterial(config.key, 'key', baseDir),
  ]);
  const ca = config.ca === undefined ? undefined : await loadMaterial(config.ca, 'ca', baseDir);
  return { cert, key, ca };
}

function toBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

async function sampleDisk(diskPath, statfsImpl) {
  let stats;
  try {
    stats = await statfsImpl(diskPath, { bigint: true });
  } catch {
    return null;
  }
  if (stats === null || typeof stats !== 'object') return null;
  const bsize = toBigInt(stats.bsize);
  const blocks = toBigInt(stats.blocks);
  const bfree = toBigInt(stats.bfree);
  if (bsize === null || blocks === null || bfree === null) return null;
  const total = bsize * blocks;
  const free = bsize * bfree;
  if (total < 1n || free < 0n || free > total || total > MAX_SAFE_BIGINT) return null;
  return { totalBytes: Number(total), freeBytes: Number(free) };
}

function parseReply(text) {
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ConsoleTelemetryError('invalid-response');
  }
  if (!hasExactKeys(value, RESPONSE_KEYS) || !validCounter(value.version, 0)) {
    throw new ConsoleTelemetryError('invalid-response');
  }
  if (value.permissions === null) return { version: value.version, permissions: null };
  if (!validPermissions(value.permissions)) throw new ConsoleTelemetryError('invalid-response');
  return { version: value.version, permissions: permissionObject(value.permissions) };
}

function requestTelemetry(options, body, timeoutMs, requestImpl) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let req;
    let response;
    let timer;

    const fail = error => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (response && typeof response.destroy === 'function' && !response.destroyed) {
        try {
          response.destroy();
        } catch {
          // The rejection already reflects the failure.
        }
      }
      if (req && typeof req.destroy === 'function' && !req.destroyed) {
        try {
          req.destroy();
        } catch {
          // The rejection already reflects the failure.
        }
      }
      reject(error);
    };

    const succeed = reply => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(reply);
    };

    const onResponse = res => {
      response = res;
      if (settled) {
        try {
          res.destroy?.();
        } catch {
          // The request has already timed out or failed.
        }
        return;
      }
      res.on('error', () => fail(new ConsoleTelemetryError('request-failed')));
      res.on('aborted', () => fail(new ConsoleTelemetryError('invalid-response')));
      const status = res.statusCode;
      if (typeof status !== 'number') {
        fail(new ConsoleTelemetryError('invalid-response'));
        return;
      }
      if (status >= 300 && status < 400) {
        fail(new ConsoleTelemetryError('redirect', status));
        return;
      }
      if (status !== 200) {
        fail(new ConsoleTelemetryError('http-status', status));
        return;
      }
      const rawLength = res.headers?.['content-length'];
      const lengthText = Array.isArray(rawLength) ? rawLength[0] : rawLength;
      if (typeof lengthText === 'string' && /^\d+$/.test(lengthText) &&
          Number(lengthText) > MAX_RESPONSE_BYTES) {
        fail(new ConsoleTelemetryError('response-too-large'));
        return;
      }
      let total = 0;
      const chunks = [];
      res.on('data', chunk => {
        if (settled) return;
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > MAX_RESPONSE_BYTES) {
          fail(new ConsoleTelemetryError('response-too-large'));
          return;
        }
        chunks.push(buffer);
      });
      res.on('end', () => {
        if (settled) return;
        if (res.complete === false) {
          fail(new ConsoleTelemetryError('invalid-response'));
          return;
        }
        const text = Buffer.concat(chunks, total).toString('utf8');
        try {
          succeed(parseReply(text));
        } catch (error) {
          fail(error instanceof ConsoleTelemetryError
            ? error
            : new ConsoleTelemetryError('invalid-response'));
        }
      });
    };

    try {
      req = requestImpl(options, onResponse);
    } catch {
      reject(new ConsoleTelemetryError('request-failed'));
      return;
    }
    if (!req || typeof req.on !== 'function' || typeof req.end !== 'function') {
      reject(new ConsoleTelemetryError('request-failed'));
      return;
    }
    req.on('error', () => fail(new ConsoleTelemetryError('request-failed')));
    if (settled) return;
    timer = setTimeout(() => fail(new ConsoleTelemetryError('timeout')), timeoutMs);
    try {
      req.end(body);
    } catch {
      fail(new ConsoleTelemetryError('request-failed'));
    }
  });
}

function baseDirectory(config, helpers) {
  for (const value of [helpers.baseDir, config.baseDir]) {
    if (typeof value === 'string' && value.length > 0 && !value.includes('\0')) {
      return path.resolve(value);
    }
  }
  return process.cwd();
}

export async function sendConsoleTelemetry(config, observation, internal = {}) {
  if (!isPlainObject(config)) throw new ConsoleTelemetryError('invalid-config');
  const helpers = isPlainObject(internal) ? internal : {};
  const baseDir = baseDirectory(config, helpers);
  const normalized = normalizeConfig(config, baseDir);
  const observed = normalizeObservation(observation);
  const statfsImpl = typeof helpers.statfs === 'function' ? helpers.statfs : statfs;
  const requestImpl = typeof helpers.request === 'function'
    ? helpers.request
    : (options, callback) => https.request(options, callback);

  const material = await loadTlsMaterial(normalized, baseDir);
  const disk = await sampleDisk(normalized.diskPath, statfsImpl);
  const body = JSON.stringify({
    id: normalized.id,
    generation: normalized.generation,
    sequence: observed.sequence,
    observedAt: observed.observedAt,
    disk,
    route: observed.route,
    rttMs: observed.rttMs,
    pairing: observed.pairing,
    auth: observed.auth,
    error: observed.error,
    appliedVersion: observed.appliedVersion,
  });

  const requestOptions = {
    protocol: 'https:',
    hostname: normalized.hostname,
    port: normalized.port,
    path: TARGET_PATH,
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
      connection: 'close',
    },
    agent: false,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    cert: material.cert,
    key: material.key,
  };
  if (material.ca !== undefined) requestOptions.ca = material.ca;
  if (net.isIP(normalized.hostname) === 0) requestOptions.servername = normalized.hostname;

  return requestTelemetry(requestOptions, body, normalized.timeoutMs, requestImpl);
}

export async function readProtectedReportConfig(filePath) {
  const text = await readSecureFile(filePath, {
    privateFile: true,
    maxBytes: MAX_CONFIG_BYTES,
    errorCode: 'invalid-config',
  });
  let config;
  try {
    config = JSON.parse(text);
  } catch {
    throw new ConsoleTelemetryError('invalid-config');
  }
  if (!isPlainObject(config)) throw new ConsoleTelemetryError('invalid-config');
  return config;
}

function parseSequenceArgument(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,9})$/.test(value)) {
    throw new ConsoleTelemetryError('invalid-sequence');
  }
  const sequence = Number(value);
  if (!validCounter(sequence, 0)) throw new ConsoleTelemetryError('invalid-sequence');
  return sequence;
}

async function main(args) {
  try {
    if (args.length !== 2) throw new ConsoleTelemetryError('usage');
    const configPath = path.resolve(args[0]);
    const sequence = parseSequenceArgument(args[1]);
    const config = await readProtectedReportConfig(configPath);
    const reply = await sendConsoleTelemetry(config, {
      sequence,
      observedAt: Date.now(),
      route: null,
      rttMs: null,
      pairing: null,
      auth: null,
      error: null,
      appliedVersion: null,
    }, { baseDir: path.dirname(configPath) });
    process.stdout.write(`${JSON.stringify({ accepted: true, sequence, version: reply.version })}\n`);
  } catch (error) {
    const known = error instanceof ConsoleTelemetryError;
    const code = known ? error.code : 'unavailable';
    const status = known && Number.isInteger(error.status) ? ` ${error.status}` : '';
    process.stderr.write(`console telemetry: ${code}${status}\n`);
    process.exitCode = 1;
  }
}

const entryPath = process.argv[1];
if (entryPath && import.meta.url === pathToFileURL(path.resolve(entryPath)).href) {
  main(process.argv.slice(2));
}
