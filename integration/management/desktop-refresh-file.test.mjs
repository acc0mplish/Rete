import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readDesktopBuild } from './build-manifest.mjs';

const build = {
  schemaVersion: 1, version: '1.2.3', os: 'linux', profile: 'agent',
  terminalExcluded: false, microphoneExcluded: true,
};
const fileError = { message: 'Invalid desktop build manifest file' };

async function fixture(t) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'rete-desktop-refresh-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'desktop-build.json');
  await fs.writeFile(path, JSON.stringify(build));
  return path;
}

function afterFileRead(t, change) {
  const open = fs.open;
  const patch = t.mock.method(fs, 'open', async (...args) => {
    const file = await open(...args);
    const read = file.read.bind(file);
    file.read = async (...readArgs) => {
      const result = await read(...readArgs);
      if (result.bytesRead === 0) await change(file);
      return result;
    };
    return file;
  });
  syncBuiltinESMExports();
  t.after(() => {
    patch.mock.restore();
    syncBuiltinESMExports();
  });
}

test('desktop reader accepts a stable file and a replacement completed before the next read', async t => {
  const path = await fixture(t);
  const first = await readDesktopBuild(path, build.os);
  assert.deepEqual(first, build);
  assert.ok(Object.isFrozen(first));

  const newer = { ...build, version: '1.2.4' };
  await fs.writeFile(path + '.next', JSON.stringify(newer).padEnd(4096));
  await fs.rename(path + '.next', path);
  assert.deepEqual(await readDesktopBuild(path, build.os), newer);
});

test('desktop reader rejects invalid paths, bytes and OS with the existing errors', async t => {
  const path = await fixture(t);
  await assert.rejects(readDesktopBuild(path, 'windows'), { message: 'Invalid desktop build manifest' });
  await assert.rejects(readDesktopBuild('desktop-build.json', build.os), fileError);
  await assert.rejects(readDesktopBuild(path + '.next', build.os), fileError);
  await fs.writeFile(path, JSON.stringify(build).padEnd(4097));
  await assert.rejects(readDesktopBuild(path, build.os), fileError);
  await fs.writeFile(path, Buffer.concat([Buffer.from(JSON.stringify(build)), Buffer.from([0xff])]));
  await assert.rejects(readDesktopBuild(path, build.os), fileError);
});

for (const [reason, change] of [
  ['atomic replacement', async path => {
    await fs.writeFile(path + '.next', JSON.stringify(build));
    await fs.rename(path + '.next', path);
  }],
  ['symlink replacement', async path => {
    await fs.rename(path, path + '.old');
    await fs.symlink(path + '.old', path);
  }],
  ['in-place size change', path => fs.truncate(path, 1)],
]) {
  test(`desktop reader rejects ${reason} during the read`, async t => {
    const path = await fixture(t);
    afterFileRead(t, () => change(path));
    await assert.rejects(readDesktopBuild(path, build.os), fileError);
  });
}

for (const field of ['mtimeNs', 'ctimeNs']) {
  test(`desktop reader rejects a same-size change to FD ${field}`, async t => {
    const path = await fixture(t);
    afterFileRead(t, file => {
      const stat = file.stat.bind(file);
      file.stat = async options => {
        const info = await stat(options);
        // Model a one-nanosecond change independently of filesystem timestamp resolution.
        info[field] += 1n;
        return info;
      };
    });
    await assert.rejects(readDesktopBuild(path, build.os), fileError);
  });
}
