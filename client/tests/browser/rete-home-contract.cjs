#!/usr/bin/env node
'use strict';

/**
 * Negative-control contract for the Rete home browser regressions (#173).
 *
 * It proves the existing tests fail for the selected reason when a real
 * regression is introduced in memory:
 *   1. rete-home-actions.cjs with an unsupported desktop-only web control
 *      injected on DOMContentLoaded (must fail on "web should lack ...").
 *   2. rete-relay-review.cjs with `onSaved(await settings.set(server, fp));`
 *      removed by an in-memory Vite pre-transform of SettingsView.tsx
 *      (must fail on waitSaved(1)).
 *
 * Required for the home-actions control:
 *   APP_URL  Loopback web app URL, same contract as rete-home-actions.cjs.
 * Optional:
 *   RETE_CONTRACT_SKIP_BASELINE=1  Run only the negative controls.
 *   RETE_CONTRACT_SKIP_HOME=1      Run only the relay-review control.
 *   RETE_CONTRACT_TIMEOUT_MS=...   Per-child timeout (default 300000).
 */

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const browserDir = __dirname;
const clientDir = path.resolve(browserDir, '../..');
const timeout = Number(process.env.RETE_CONTRACT_TIMEOUT_MS || 300000);
assert.ok(Number.isFinite(timeout) && timeout > 0, 'RETE_CONTRACT_TIMEOUT_MS must be positive');
const skipBaseline = process.env.RETE_CONTRACT_SKIP_BASELINE === '1';
const skipHome = process.env.RETE_CONTRACT_SKIP_HOME === '1';
const appUrl = process.env.APP_URL;

function childEnv(overrides) {
  const env = { ...process.env };
  delete env.RETE_HOME_ACTIONS_NEGATIVE;
  delete env.RETE_RELAY_REVIEW_NEGATIVE;
  return { ...env, ...overrides };
}

function run(script, overrides) {
  return spawnSync(process.execPath, [path.join(browserDir, script)], {
    cwd: clientDir,
    env: childEnv(overrides),
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function outputOf(result) {
  return `${result.stdout || ''}\n${result.stderr || ''}`;
}

function expectSuccess(label, script, overrides) {
  const result = run(script, overrides);
  assert.equal(result.error, undefined,
    `${label}: child failed to run: ${result.error && result.error.message}`);
  assert.equal(result.signal, null,
    `${label}: expected clean exit, got signal ${result.signal}\n${outputOf(result)}`);
  assert.equal(result.status, 0,
    `${label}: expected success, got exit ${result.status}\n${outputOf(result)}`);
  console.log(`PASS baseline ${label}`);
}

function expectSelectedFailure(label, script, overrides, expected, forbidden = []) {
  const result = run(script, overrides);
  assert.equal(result.error, undefined,
    `${label}: child failed to run: ${result.error && result.error.message}`);
  assert.equal(result.signal, null,
    `${label}: expected an assertion failure, got signal ${result.signal}\n${outputOf(result)}`);
  assert.notEqual(result.status, 0,
    `${label}: negative control exited 0 (false pass)\n${outputOf(result)}`);
  const output = outputOf(result);
  for (const needle of expected) {
    assert.ok(output.includes(needle),
      `${label}: expected selected failure ${JSON.stringify(needle)} in output\n${output}`);
  }
  for (const needle of forbidden) {
    assert.ok(!output.includes(needle),
      `${label}: unexpected failure ${JSON.stringify(needle)} in output\n${output}`);
  }
  console.log(`PASS negative ${label} (selected failure: ${expected.join(', ')})`);
}

(async () => {
  if (skipHome) {
    console.log('SKIP home-actions control (RETE_CONTRACT_SKIP_HOME=1)');
  } else {
    assert.ok(appUrl, 'APP_URL is required for the rete-home-actions negative control');
    if (!skipBaseline) {
      expectSuccess('rete-home-actions', 'rete-home-actions.cjs', { APP_URL: appUrl });
    } else {
      console.log('SKIP baseline rete-home-actions (RETE_CONTRACT_SKIP_BASELINE=1)');
    }
    expectSelectedFailure(
      'rete-home-actions unsupported-web-control',
      'rete-home-actions.cjs',
      { APP_URL: appUrl, RETE_HOME_ACTIONS_NEGATIVE: 'unsupported-web-control' },
      ['web should lack tailscale-accounts'],
      ['unknown RETE_HOME_ACTIONS_NEGATIVE', 'APP_URL is required'],
    );
  }

  if (!skipBaseline) {
    expectSuccess('rete-relay-review', 'rete-relay-review.cjs', {});
  } else {
    console.log('SKIP baseline rete-relay-review (RETE_CONTRACT_SKIP_BASELINE=1)');
  }
  expectSelectedFailure(
    'rete-relay-review drop-on-saved',
    'rete-relay-review.cjs',
    { RETE_RELAY_REVIEW_NEGATIVE: 'drop-on-saved' },
    ['waitSaved(1) failed'],
    ['negative control target not found', 'unknown RETE_RELAY_REVIEW_NEGATIVE'],
  );
  console.log('OK: rete home negative controls failed on their selected assertions');
})().catch(error => {
  console.error(error && error.stack ? error.stack : error);
  process.exitCode = 1;
});
