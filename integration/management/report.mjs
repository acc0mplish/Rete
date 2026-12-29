import { randomInt, randomUUID, X509Certificate } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync } from 'node:fs';
import { link, lstat, open, readFile, rename, unlink } from 'node:fs/promises';
import { basename, isAbsolute, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readDesktopBuild, readFeatureSnapshot, readFrontendBuild } from './build-manifest.mjs';
import { probePlatform, validatePreflightProbe } from './probe-platform.mjs';
import { sendReport } from './report-ack.mjs';
import { sendReadiness } from './report-readiness.mjs';
import { validFeatures } from './registry/features.mjs';
import { runWatchOnce } from './watch-once.mjs';

export { sendReport };

const reportPath = '/api/management/reports';
const platforms = { win32: 'windows', darwin: 'macos', linux: 'linux' };
const positive = (value) => Number.isSafeInteger(value) && value > 0;
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const usage = 'node report.mjs CONFIG [--once [--init] | --foreground | --check | --watch-once]';
const desktopRefreshError = new Error('Desktop build manifest refresh failed');
const featureRefreshError = new Error('Feature snapshot refresh failed');
const hostStreamEndedError = new Error('Host feature stream ended');

export function parseArgs([config, ...flags]) {
  const once = flags.includes('--once');
  const init = flags.includes('--init');
  const check = flags.length === 1 && flags[0] === '--check';
  const watchOnce = flags.length === 1 && flags[0] === '--watch-once';
  const foregroundStream = flags.length === 2 && flags.includes('--foreground');
  const hostChecks = foregroundStream && flags.includes('--host-checks');
  const hostStream = hostChecks || (foregroundStream && flags.includes('--host-stream'));
  if (!config || config.startsWith('-') || new Set(flags).size !== flags.length ||
      (!check && !watchOnce && !hostStream && flags.some((flag) => !['--once', '--init', '--foreground'].includes(flag))) ||
      (init && !once) || (once && flags.includes('--foreground'))) {
    throw new Error('Usage: ' + usage);
  }
  if (watchOnce) return { config, once: true, init: false, watchOnce };
  if (hostChecks) return { config, once, init, hostStream, hostChecks };
  if (hostStream) return { config, once, init, hostStream };
  return check ? { config, once, init, check } : { config, once, init };
}

function validateConfig(config) {
  const { endpoint, ca, cert, key, state, id, generation } = config;
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' ||
      url.pathname !== reportPath || url.href !== url.origin + reportPath ||
      typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
      !positive(generation) ||
      [ca, cert, key, state].some((path) => typeof path !== 'string' || !isAbsolute(path))) {
    throw new Error('Invalid reporter configuration');
  }
  return url;
}

async function readSequence(path, binding, allowMissing = false) {
  let entry;
  try {
    entry = await lstat(path, { bigint: true });
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!entry.isFile()) throw new Error('Reporter state must be an owner-only regular file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino ||
        (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n))) {
      throw new Error('Reporter state must be an owner-only regular file');
    }
    const state = JSON.parse(await file.readFile('utf8'));
    if (state.id !== binding.id || state.generation !== binding.generation ||
        state.fingerprint !== binding.fingerprint || !positive(state.sequence) ||
        !positive(state.sequence + 1)) {
      throw new Error('Invalid reporter state or installation binding');
    }
    return state.sequence;
  } finally {
    await file.close();
  }
}

async function saveSequence(path, state, init) {
  const temp = path + '.' + randomUUID();
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(state) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    if (init) await link(temp, path);
    else await rename(temp, path);
    if (process.platform !== 'win32') {
      const directory = await open(dirname(path), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

function validateStateDirectory(path) {
  const directory = lstatSync(dirname(path));
  if (!directory.isDirectory() || (process.getuid &&
      (directory.uid !== process.getuid() || (directory.mode & 0o022) !== 0))) {
    throw new Error('Unsafe reporter lock directory');
  }
}

function acquireLock(path, DatabaseSync) {
  validateStateDirectory(path);
  // Only create the inode here. Closing another descriptor for an existing
  // SQLite file can release this process's POSIX locks.
  try {
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = lstatSync(path);
  // No schema or data writes. The lock stays empty, including after SIGKILL.
  if (!info.isFile() || info.nlink !== 1 || info.size !== 0 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o7777) !== 0o600)) ||
      ['-journal', '-wal', '-shm'].some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }))) {
    throw new Error('Unsafe reporter lock');
  }
  const db = new DatabaseSync(path, { timeout: 0 });
  try {
    // Keep the rollback journal off disk so a crash leaves no sidecar.
    db.exec('PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE');
    return db;
  } catch (error) {
    db.close();
    if (error.errcode === 5) throw new Error('Reporter already running');
    throw error;
  }
}

async function readReportCredentials(config) {
  const [ca, cert, key] = await Promise.all([
    readFile(config.ca), readFile(config.cert), readFile(config.key),
  ]);
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  return { tls: { ca, cert, key }, fingerprint };
}

export async function runReadiness(config, {
  signal = new AbortController().signal, send = sendReadiness,
} = {}) {
  const url = validateConfig(config);
  const { id, generation, state } = config;
  // A trailing separator names a directory, so it cannot describe a missing state file.
  if (state.endsWith('/') || (process.platform === 'win32' && state.endsWith('\\'))) {
    throw new Error('Invalid reporter state path');
  }
  const { tls, fingerprint } = await readReportCredentials(config);
  validateStateDirectory(state);
  const localSequence = await readSequence(state, { id, generation, fingerprint }, true);
  if (localSequence === null) validateStateDirectory(state);
  return send(url, tls, { id, generation, localSequence }, signal);
}

export async function runReporter(config, {
  once, init, signal = new AbortController().signal,
  send = sendReport, wait = sleep, onError = () => {}, watchOnce = false, lease, journal, hostStream,
  hostChecks = false,
} = {}) {
  if (watchOnce && (once !== true || init)) throw new Error('--watch-once must run alone');
  if (watchOnce && (process.platform === 'win32' || !process.getuid)) {
    throw new Error('--watch-once requires POSIX');
  }
  if (init && !once) throw new Error('--init requires --once');
  if (once) signal.throwIfAborted();
  const url = validateConfig(config);
  const { id, generation, state } = config;
  if (typeof hostChecks !== 'boolean' ||
      (hostChecks && (hostStream == null || !Object.hasOwn(config, 'preflightProbe')))) {
    throw new Error('Invalid reporter configuration');
  }
  const hasDesktopManifest = Object.hasOwn(config, 'desktopManifest');
  const desktopManifest = hasDesktopManifest ? config.desktopManifest : undefined;
  const refreshDesktopManifest = Object.hasOwn(config, 'refreshDesktopManifest')
    ? config.refreshDesktopManifest : false;
  if (typeof refreshDesktopManifest !== 'boolean' || (refreshDesktopManifest && !hasDesktopManifest)) {
    throw new Error('Invalid reporter configuration');
  }
  const hasFrontendManifest = Object.hasOwn(config, 'frontendManifest');
  const hasFeatures = Object.hasOwn(config, 'features');
  const hasFeatureSnapshot = Object.hasOwn(config, 'featureSnapshot');
  if (hostStream !== undefined && (process.platform !== 'darwin' || once || init || watchOnce ||
      hasFeatures || hasFeatureSnapshot || hasFrontendManifest || hasDesktopManifest)) {
    throw new Error('Host feature stream requires macOS periodic reporting without configured feature sources');
  }
  const featureSnapshot = hasFeatureSnapshot ? config.featureSnapshot : undefined;
  if (hasFeatureSnapshot && (hasDesktopManifest || hasFrontendManifest || hasFeatures ||
      typeof featureSnapshot !== 'string' || !isAbsolute(featureSnapshot) ||
      basename(featureSnapshot) !== 'feature-status.json' || featureSnapshot.endsWith('/') ||
      (process.platform === 'win32' && featureSnapshot.endsWith('\\')))) {
    throw new Error('Invalid reporter configuration');
  }
  if (hasDesktopManifest && (hasFrontendManifest || hasFeatures)) {
    throw new Error('Invalid reporter configuration');
  }
  let features;
  if (hasFeatures) {
    const configuredFeatures = config.features;
    if (hasFrontendManifest || !validFeatures(configuredFeatures)) throw new Error('Invalid reporter configuration');
    features = Object.freeze({
      profile: configuredFeatures.profile,
      modules: Object.freeze({ ...configuredFeatures.modules }),
    });
  }
  const frontendManifest = hasFrontendManifest ? config.frontendManifest : undefined;
  const preflightProbe = Object.hasOwn(config, 'preflightProbe')
    ? await validatePreflightProbe(config.preflightProbe) : undefined;
  const frontendBuild = hasFrontendManifest ? await readFrontendBuild(frontendManifest) : undefined;
  const os = platforms[process.platform];
  if (!os) throw new Error('Unsupported operating system');
  const desktopBuild = hasDesktopManifest ? await readDesktopBuild(desktopManifest, os) : undefined;
  const [{ tls, fingerprint }, { version }, { DatabaseSync }] = await Promise.all([
    readReportCredentials(config),
    desktopBuild ?? readJson(new URL('../../client/package.json', import.meta.url)),
    import('node:sqlite'),
  ]);
  const featureBinding = { id, generation, os, version };
  if (hasFeatureSnapshot) {
    features = await readFeatureSnapshot(featureSnapshot, featureBinding);
    signal.throwIfAborted();
  }
  const binding = { id, generation, fingerprint };
  const prepareReport = async (sequence, reportDesktopBuild, reportFeatures) => {
    const body = { id, generation, sequence, os, version: reportDesktopBuild?.version ?? version };
    if (reportFeatures) body.features = reportFeatures;
    if (frontendBuild) body.frontendBuild = frontendBuild;
    if (reportDesktopBuild) body.desktopBuild = reportDesktopBuild;
    if (preflightProbe) body.preflight = await probePlatform(os, preflightProbe);
    return body;
  };
  const createHostStream = hostStream === undefined ? undefined : (await import('./host-stream.mjs')).createHostStream;
  const lock = acquireLock(state + '.lock', DatabaseSync);
  let reader;
  const checkHostStreamEnd = () => {
    if (!signal.aborted && reader?.ended) throw hostStreamEndedError;
  };
  try {
    reader = createHostStream?.(hostStream, featureBinding, signal, hostChecks);
    let sequence = init ? 0 : await readSequence(state, binding);
    if (watchOnce) {
      signal.throwIfAborted();
      const body = await prepareReport(sequence + 1, desktopBuild, features);
      return await runWatchOnce({
        url, tls, body, state, signal, send, lease, journal,
        persistSequence: () => saveSequence(state, { ...binding, sequence: body.sequence }, false),
      });
    }
    let firstCycle = true;
    while (!signal.aborted) {
      checkHostStreamEnd();
      let reportDesktopBuild = desktopBuild;
      let reportFeatures = features;
      if (!firstCycle && refreshDesktopManifest) {
        try {
          reportDesktopBuild = await readDesktopBuild(desktopManifest, os);
        } catch {
          if (signal.aborted) break;
          reportDesktopBuild = undefined;
          onError(desktopRefreshError);
        }
        if (signal.aborted) break;
      }
      if (!firstCycle && hasFeatureSnapshot) {
        try {
          reportFeatures = await readFeatureSnapshot(featureSnapshot, featureBinding);
        } catch {
          if (signal.aborted) break;
          reportFeatures = undefined;
          onError(featureRefreshError);
        }
        if (signal.aborted) break;
      }
      firstCycle = false;
      if (reader) {
        try {
          reportFeatures = await reader.take();
        } catch {
          if (signal.aborted) break;
          checkHostStreamEnd();
        }
        if (signal.aborted) break;
        checkHostStreamEnd();
      }
      if (reader && (!reportFeatures || !reader.current(reportFeatures))) {
        onError(featureRefreshError);
      } else if ((!refreshDesktopManifest || reportDesktopBuild) && (!hasFeatureSnapshot || reportFeatures)) {
        sequence += 1;
        if (!positive(sequence)) throw new Error('Reporter sequence exhausted');
        await saveSequence(state, { ...binding, sequence }, init);
        if (signal.aborted) break;
        checkHostStreamEnd();
        try {
          const body = await prepareReport(sequence, reportDesktopBuild, reportFeatures);
          if (signal.aborted) break;
          checkHostStreamEnd();
          const current = !reader || reader.current(reportFeatures);
          const checks = hostChecks && current ? reader.checks(reportFeatures) : undefined;
          if (!current || (hostChecks && !checks)) {
            onError(featureRefreshError);
          } else {
            if (checks) {
              body.preflight.screen = checks.screen;
              body.preflight.input = checks.input;
            }
            await send(url, tls, body, reader?.signal ?? signal);
          }
        } catch (error) {
          checkHostStreamEnd();
          if (once) throw error;
          onError(error);
        }
      }
      if (once || signal.aborted) break;
      checkHostStreamEnd();
      try {
        await wait(randomInt(55_000, 65_001), undefined, { signal: reader?.signal ?? signal });
      } catch (error) {
        checkHostStreamEnd();
        if (!signal.aborted || error.name !== 'AbortError') throw error;
      }
    }
  } finally {
    try {
      reader?.close();
    } finally {
      lock.close();
    }
  }
  if (once) signal.throwIfAborted();
}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const args = process.argv.slice(2);
  try {
    const { config, once, init, check, watchOnce, hostStream, hostChecks } = parseArgs(args);
    if (check) {
      try {
        const result = await runReadiness(await readJson(config), { signal: controller.signal });
        console.log(JSON.stringify(result));
      } catch {
        console.error('보고 준비 점검 실패. 설정, TLS 및 상태를 확인하세요.');
        process.exitCode = 1;
      }
      return;
    }
    const result = await runReporter(await readJson(config), {
      once, init, watchOnce, signal: controller.signal,
      ...(hostStream ? { hostStream: process.stdin, hostChecks } : {}),
      onError: (error) => console.error(error === desktopRefreshError
        ? '데스크톱 빌드 근거 갱신 실패. 다음 주기에 다시 확인합니다.'
        : error === featureRefreshError
        ? '기능 상태 갱신 실패. 다음 주기에 다시 확인합니다.'
        : controller.signal.aborted
        ? '보고 전송 취소. 순번은 --check로 대조할 수 있습니다.'
        : '보고 수락 확인 불가. --check로 순번을 대조할 수 있습니다. 다음 주기에는 새 순번을 사용합니다.'),
    });
    if (watchOnce) console.log(JSON.stringify(result));
  } catch {
    if (args.includes('--watch-once')) {
      console.error('보고 확인 실패. 사용법과 설정을 확인하고 작업 상태를 대조하세요.');
      process.exitCode = 1;
      return;
    }
    console.error(controller.signal.aborted
      ? '보고 실행 취소. 순번은 --check로 대조할 수 있습니다.'
      : '보고 실행 실패. 설정, TLS 및 상태를 확인하세요. 순번은 --check로 대조할 수 있습니다.');
    console.error('사용법: ' + usage);
    process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
