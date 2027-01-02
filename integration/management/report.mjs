import { randomInt } from 'node:crypto';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, isAbsolute, dirname, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { readDesktopBuild, readFeatureSnapshot } from './build-manifest.mjs';
import { relaySource } from './relay-snapshot.mjs';
import { sendReport } from './report-ack.mjs';
import { createReportPreparation, readReportSources } from './report-preparation.mjs';
import { certificateFingerprint, positive, readSequence, saveSequence } from './report-sequence.mjs';
import { sendReadiness } from './report-readiness.mjs';
import { trustSource } from './trust-snapshot.mjs';
import { validFeatures } from './registry/features.mjs';
import { receiveConsolePolicy } from './console/policy-receiver.mjs';
import { runWatchOnce } from './watch-once.mjs';

export { receiveConsolePolicy, sendReport };

export async function runDurableWindowsReporter(options) {
  const url = validateEndpoint(options.url);
  const { ca, cert, key } = options.tls;
  const runner = await import('./windows-reporter-reservations.mjs');
  return runner.runDurableWindowsReporter({ ...options, url, tls: { ca, cert, key } });
}

const reportPath = '/api/management/reports';
const platforms = { win32: 'windows', darwin: 'macos', linux: 'linux' };
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'));
const usage = 'node report.mjs CONFIG [--once [--init] | --foreground | --check | --watch-once]';
const desktopRefreshError = new Error('Desktop build manifest refresh failed');
const featureRefreshError = new Error('Feature snapshot refresh failed');
const hostStreamEndedError = new Error('Host feature stream ended');
const consolePolicyError = new Error('Console policy exchange failed');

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

function validateEndpoint(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.hostname !== '127.0.0.1' ||
      url.pathname !== reportPath || url.href !== url.origin + reportPath) {
    throw new Error('Invalid reporter configuration');
  }
  return url;
}

function validateConfig(config) {
  const { endpoint, ca, cert, key, state, id, generation } = config;
  const url = validateEndpoint(endpoint);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
      !positive(generation) ||
      [ca, cert, key, state].some((path) => typeof path !== 'string' || !isAbsolute(path))) {
    throw new Error('Invalid reporter configuration');
  }
  return url;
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
  const fingerprint = certificateFingerprint(cert);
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

async function exchangeConsolePolicy({
  consolePolicy, receivePolicy, url, tls, binding, signal, callerSignal = signal, onError,
}) {
  if (!consolePolicy || signal.aborted || callerSignal.aborted) return;
  try {
    await receivePolicy(url, tls, binding, signal);
  } catch {
    onError(consolePolicyError);
  }
}

export async function runReporter(config, {
  once, init, signal = new AbortController().signal,
  send = sendReport, wait = sleep, onError = () => {}, watchOnce = false, lease, journal, hostStream,
  hostChecks = false, receivePolicy = receiveConsolePolicy,
} = {}) {
  if (watchOnce && (once !== true || init)) throw new Error('--watch-once must run alone');
  if (watchOnce && (process.platform === 'win32' || !process.getuid)) {
    throw new Error('--watch-once requires POSIX');
  }
  if (init && !once) throw new Error('--init requires --once');
  if (once) signal.throwIfAborted();
  const url = validateConfig(config);
  const consolePolicy = Object.hasOwn(config, 'consolePolicy') ? config.consolePolicy : false;
  if (typeof consolePolicy !== 'boolean' ||
      (consolePolicy && typeof receivePolicy !== 'function')) {
    throw new Error('Invalid reporter configuration');
  }
  const relay = relaySource(config);
  const trust = trustSource(config);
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
  const os = platforms[process.platform];
  if (!os) throw new Error('Unsupported operating system');
  const { linuxDesktop, preflightProbe, frontendBuild, desktopBuild } =
    await readReportSources(config, { os, once, watchOnce, hostStream });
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
  const prepareReport = createReportPreparation({
    binding, os, version, frontendBuild, preflightProbe, relay, trust, linuxDesktop, send,
  });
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
      const { body, transmit } = await prepareReport(sequence + 1, desktopBuild, features);
      const result = await runWatchOnce({
        url, tls, body, state, signal, send: transmit, lease, journal,
        persistSequence: () => saveSequence(state, { ...binding, sequence: body.sequence }, false),
      });
      if (result.state === 'accepted') {
        await exchangeConsolePolicy({
          consolePolicy, receivePolicy, url, tls,
          binding: { id, generation, sequence: body.sequence }, signal, onError,
        });
      }
      return result;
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
          const { body, transmit } = await prepareReport(sequence, reportDesktopBuild, reportFeatures);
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
            const sendSignal = reader?.signal ?? signal;
            await transmit(url, tls, body, sendSignal);
            await exchangeConsolePolicy({
              consolePolicy, receivePolicy, url, tls,
              binding: { id, generation, sequence: body.sequence },
              signal: sendSignal, callerSignal: signal, onError,
            });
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

export async function runCli(args, {
  signal = new AbortController().signal,
  readConfig = readJson,
  readiness = runReadiness,
  reporter = runReporter,
  reporterOptions = {},
  log = console.log,
  errorLog = console.error,
  setExitCode = (code) => { process.exitCode = code; },
} = {}) {
  try {
    const { config, once, init, check, watchOnce, hostStream, hostChecks } = parseArgs(args);
    if (check) {
      try {
        const result = await readiness(await readConfig(config), { signal });
        log(JSON.stringify(result));
      } catch {
        errorLog('보고 준비 점검 실패. 설정, TLS 및 상태를 확인하세요.');
        setExitCode(1);
      }
      return;
    }
    const result = await reporter(await readConfig(config), {
      ...reporterOptions,
      once, init, watchOnce, signal,
      ...(hostStream ? { hostStream: process.stdin, hostChecks } : {}),
      onError: (error) => {
        if (error === consolePolicyError) {
          errorLog('보고는 수락되었으나 콘솔 정책 확인에 실패했습니다.');
          if (once && !watchOnce) setExitCode(1);
          return;
        }
        errorLog(error === desktopRefreshError
          ? '데스크톱 빌드 근거 갱신 실패. 다음 주기에 다시 확인합니다.'
          : error === featureRefreshError
          ? '기능 상태 갱신 실패. 다음 주기에 다시 확인합니다.'
          : signal.aborted
          ? '보고 전송 취소. 순번은 --check로 대조할 수 있습니다.'
          : '보고 수락 확인 불가. --check로 순번을 대조할 수 있습니다. 다음 주기에는 새 순번을 사용합니다.');
      },
    });
    if (watchOnce) log(JSON.stringify(result));
  } catch {
    if (args.includes('--watch-once')) {
      errorLog('보고 확인 실패. 사용법과 설정을 확인하고 작업 상태를 대조하세요.');
      setExitCode(1);
      return;
    }
    errorLog(signal.aborted
      ? '보고 실행 취소. 순번은 --check로 대조할 수 있습니다.'
      : '보고 실행 실패. 설정, TLS 및 상태를 확인하세요. 순번은 --check로 대조할 수 있습니다.');
    errorLog('사용법: ' + usage);
    setExitCode(1);
  }
}

async function main() {
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    await runCli(process.argv.slice(2), { signal: controller.signal });
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
