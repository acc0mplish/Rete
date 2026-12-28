import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readFrontendBuild } from './build-manifest.mjs';

const fileError = { message: 'Invalid frontend build manifest file' };

function buildManifest(profile) {
  const modules = ['terminal', 'clipboard.text-image'];
  const profileRouteModules = profile === 'agent' ? ['terminal'] : modules;
  const boundaries = modules.map(module => {
    const present = profileRouteModules.includes(module);
    return { module, present, files: present ? [`assets/${module}.js`] : [] };
  });
  return {
    schemaVersion: 1, profile, profileRouteModules, excludedRouteModules: [], boundaries,
    excludedModules: [], files: boundaries.flatMap(row => row.files),
  };
}

async function fixture(t, profile = 'full') {
  const dir = await fs.mkdtemp(join(tmpdir(), 'rete-frontend-read-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'module-chunks.json');
  await fs.writeFile(path, JSON.stringify(buildManifest(profile)));
  return path;
}

function afterFileRead(t, path, change) {
  const open = fs.open;
  const patch = t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args);
    if (args[0] === path) {
      const read = file.read.bind(file);
      file.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (result.bytesRead === 0) await change(file);
        return result;
      };
    }
    return file;
  });
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
  syncBuiltinESMExports();
}

for (const [profile, clipboard] of [['full', true], ['controller', true], ['agent', false]]) {
  test(`frontend reader accepts a stable ${profile} manifest`, async t => {
    const path = await fixture(t, profile);
    const build = await readFrontendBuild(path);
    assert.deepEqual(build, { profile, terminal: true, clipboard });
    assert.ok(Object.isFrozen(build));
  });
}

for (const [reason, change] of [
  ['atomic replacement', async path => {
    await fs.copyFile(path, path + '.next');
    await fs.rename(path + '.next', path);
  }],
  ['symlink replacement', async path => {
    await fs.rename(path, path + '.old');
    await fs.symlink(path + '.old', path);
  }],
  ['in-place size change', path => fs.appendFile(path, ' ')],
]) {
  test(`frontend reader rejects ${reason} during the read`, async t => {
    const path = await fixture(t);
    afterFileRead(t, path, () => change(path));
    await assert.rejects(readFrontendBuild(path), fileError);
  });
}

for (const field of ['mtimeNs', 'ctimeNs']) {
  test(`frontend reader rejects a same-size change to FD ${field}`, async t => {
    const path = await fixture(t);
    afterFileRead(t, path, file => {
      const stat = file.stat.bind(file);
      file.stat = async options => {
        const info = await stat(options);
        // Model a one-nanosecond change independently of filesystem resolution.
        info[field] += 1n;
        return info;
      };
    });
    await assert.rejects(readFrontendBuild(path), fileError);
  });
}
