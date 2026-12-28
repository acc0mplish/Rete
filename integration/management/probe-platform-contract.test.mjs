import assert from 'node:assert/strict';
import test from 'node:test';
import { probePlatform } from './probe-platform.mjs';
import { validPreflight } from './registry/preflight.mjs';

const config = { directory: '/local-volume', requiredMiB: 1 };
const readSpace = async () => ({ bavail: 256n, bsize: 4096n });
const common = { arch: 'x64', requiredMiB: 1, space: 'enough' };
const platformFields = {
  windows: { install: 'unknown', service: 'unknown', tray: 'unknown', session: 'unknown' },
  linux: { session: 'unknown', capture: 'unknown', input: 'unknown' },
  macos: { screen: 'unknown', input: 'unknown' },
};

test('registry accepts probe reports with unknown platform fields, even when space measurement fails', async () => {
  const unavailableSpace = async () => { throw new Error('space unavailable'); };
  for (const [os, fields] of Object.entries(platformFields)) {
    const options = { arch: 'x64', session: 'tty', readSpace };
    const measured = await probePlatform(os, config, options);
    assert.deepEqual(measured, { ...common, ...fields }, os);
    assert.equal(validPreflight(os, measured), true, os);

    const unmeasured = await probePlatform(os, config, { ...options, readSpace: unavailableSpace });
    assert.deepEqual(unmeasured, { ...common, ...fields, space: 'unknown' }, os);
    assert.equal(validPreflight(os, unmeasured), true, os);
  }
});

test('Linux probe reports session changes and accepts a missing session', async () => {
  const options = { arch: 'x64', readSpace };
  for (const session of ['x11', 'wayland']) {
    const report = await probePlatform('linux', config, { ...options, session });
    assert.deepEqual(report, { ...common, ...platformFields.linux, session });
    assert.equal(validPreflight('linux', report), true);
  }

  const previousSession = process.env.XDG_SESSION_TYPE;
  let pendingReport;
  try {
    delete process.env.XDG_SESSION_TYPE;
    pendingReport = probePlatform('linux', config, options);
  } finally {
    if (previousSession !== undefined) process.env.XDG_SESSION_TYPE = previousSession;
  }
  const report = await pendingReport;
  assert.deepEqual(report, { ...common, ...platformFields.linux });
  assert.equal(validPreflight('linux', report), true);
});
