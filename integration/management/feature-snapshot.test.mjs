import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readFeatureSnapshot } from './build-manifest.mjs';

const filename = 'feature-status.json';
const binding = { id: 'synthetic-device', generation: 3, os: 'linux', version: '1.2.3' };
const features = {
  profile: 'controller',
  modules: {
    terminal: 'permission-required',
    'clipboard.text-image': 'policy-blocked',
    'core.host': 'not-applicable',
  },
};
const snapshot = { schemaVersion: 1, ...binding, features };
const document = JSON.stringify(snapshot);
function invalid(error) {
  assert.equal(error.constructor, Error);
  assert.equal(error.message, 'Invalid feature snapshot');
  assert.equal(error.cause, undefined);
  assert.deepEqual(Object.keys(error), []);
  return true;
}

async function fixture(t, contents = document) {
  const dir = await fs.mkdtemp(join(tmpdir(), 'rete-feature-snapshot-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const path = join(dir, filename);
  await fs.writeFile(path, contents);
  return path;
}

test('reads frozen features from an exact 4096-byte snapshot and accepts a stable replacement', async t => {
  const path = await fixture(t);
  await fs.writeFile(path, document.padEnd(4096));
  const result = await readFeatureSnapshot(path, binding);
  assert.deepEqual(result, features);
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.modules));

  const nextFeatures = { profile: 'agent', modules: { 'core.host': 'available' } };
  const replacement = path + '.next';
  await fs.writeFile(replacement, JSON.stringify({ ...snapshot, features: nextFeatures }));
  await fs.rename(replacement, path);
  assert.deepEqual(await readFeatureSnapshot(path, binding), nextFeatures);
});

const macBinding = { ...binding, os: 'macos' };
const macHostSnapshot = (profile, status) => ({
  schemaVersion: 1,
  ...macBinding,
  features: { profile, modules: { 'core.host': status } },
});
const probeLine = value => `${JSON.stringify(value)}\n`;

test('reads macOS host-only snapshots and refreshes after an atomic replacement', async t => {
  const available = macHostSnapshot('full', 'available');
  const required = macHostSnapshot('full', 'permission-required');
  const path = await fixture(t, probeLine(available));
  assert.deepEqual(await readFeatureSnapshot(path, macBinding), available.features);

  const replacement = path + '.next';
  await fs.writeFile(replacement, probeLine(required));
  await fs.rename(replacement, path);
  assert.deepEqual(await readFeatureSnapshot(path, macBinding), required.features);
});

test('reads a macOS controller host-only snapshot as not applicable', async t => {
  const controller = macHostSnapshot('controller', 'not-applicable');
  const path = await fixture(t, probeLine(controller));
  assert.deepEqual(await readFeatureSnapshot(path, macBinding), controller.features);
});

test('rejects macOS host snapshots with invalid bindings or host statuses', async t => {
  const available = macHostSnapshot('full', 'available');
  const path = await fixture(t, probeLine(available));
  for (const [label, value] of [
    ['ID mismatch', { ...available, id: 'other-synthetic-device' }],
    ['generation mismatch', { ...available, generation: 4 }],
    ['OS mismatch', { ...available, os: 'linux' }],
    ['version mismatch', { ...available, version: '1.2.4' }],
    ['unknown host status', macHostSnapshot('full', 'unknown')],
    ['full host not applicable', macHostSnapshot('full', 'not-applicable')],
    ['controller host available', macHostSnapshot('controller', 'available')],
    ['controller host permission required', macHostSnapshot('controller', 'permission-required')],
  ]) {
    await t.test(label, async () => {
      await fs.writeFile(path, probeLine(value));
      await assert.rejects(readFeatureSnapshot(path, macBinding), invalid);
    });
  }
});

test('rejects invalid paths and file types with a sanitized error', async t => {
  const path = await fixture(t);
  const dir = dirname(path);
  const wrongName = join(dir, 'synthetic-private.json');
  await fs.writeFile(wrongName, document);
  const missing = join(dir, 'synthetic-missing', filename);
  for (const invalidPath of [null, filename, wrongName, missing]) {
    await assert.rejects(readFeatureSnapshot(invalidPath, binding), invalid);
  }

  const target = path + '.target';
  await fs.rename(path, target);
  await fs.symlink(target, path);
  await assert.rejects(readFeatureSnapshot(path, binding), invalid);
  await fs.unlink(path);
  await fs.mkdir(path);
  await assert.rejects(readFeatureSnapshot(path, binding), invalid);
});

test('rejects oversized, malformed JSON and invalid UTF-8 without leaking input', async t => {
  const path = await fixture(t);
  const malformedUtf8 = Buffer.from(document);
  malformedUtf8[malformedUtf8.indexOf(binding.id)] = 0xff;
  for (const [label, bytes, expected = binding] of [
    ['4097 bytes', document.padEnd(4097)],
    ['malformed JSON', '{"synthetic-private-value":'],
    // A lenient decoder produces the expected ID.
    ['invalid UTF-8 in otherwise valid JSON', malformedUtf8,
      { ...binding, id: '\uFFFD' + binding.id.slice(1) }],
  ]) {
    await t.test(label, async () => {
      await fs.writeFile(path, bytes);
      await assert.rejects(readFeatureSnapshot(path, expected), invalid);
    });
  }
});

test('rejects invalid snapshot shape and each mismatched binding field', async t => {
  const path = await fixture(t);
  for (const [label, value] of [
    ['non-object root', [snapshot]],
    ['unsupported schema version', { ...snapshot, schemaVersion: 2 }],
    ['missing field', { ...snapshot, schemaVersion: undefined }],
    ['extra field', { ...snapshot, privateMarker: 'synthetic-private-value' }],
    ['ID mismatch', { ...snapshot, id: 'other-synthetic-device' }],
    ['generation mismatch', { ...snapshot, generation: 4 }],
    ['generation type mismatch', { ...snapshot, generation: '3' }],
    ['OS mismatch', { ...snapshot, os: 'windows' }],
    ['version mismatch', { ...snapshot, version: '1.2.4' }],
  ]) {
    await t.test(label, async () => {
      await fs.writeFile(path, JSON.stringify(value));
      await assert.rejects(readFeatureSnapshot(path, binding), invalid);
    });
  }
});

test('rejects invalid profiles, module identifiers and statuses', async t => {
  const path = await fixture(t);
  for (const [label, value] of [
    ['unknown profile', { ...features, profile: 'synthetic-private-profile' }],
    ['extra features key', { ...features, extra: true }],
    ['missing modules', { profile: 'agent' }],
    ['array modules', { ...features, modules: ['available'] }],
    ['empty modules', { ...features, modules: {} }],
    ['unknown module', { ...features, modules: { ...features.modules, microphone: 'available' } }],
    ['unknown status', { ...features, modules: { terminal: 'unknown' } }],
    ['not-applicable on terminal', { ...features, modules: { terminal: 'not-applicable' } }],
    ['controller host available', { ...features, modules: { 'core.host': 'available' } }],
    ['agent host not-applicable', { ...features, profile: 'agent' }],
  ]) {
    await t.test(label, async () => {
      await fs.writeFile(path, JSON.stringify({ ...snapshot, features: value }));
      await assert.rejects(readFeatureSnapshot(path, binding), invalid);
    });
  }
});

for (const [label, replace] of [
  ['regular file', async path => {
    await fs.writeFile(path + '.next', document);
    await fs.rename(path + '.next', path);
  }],
  ['symlink', async path => {
    await fs.rename(path, path + '.old');
    await fs.symlink(path + '.old', path);
  }],
]) {
  test(`rejects replacement with a ${label} during the read`, async t => {
    const path = await fixture(t);
    const open = fs.open;
    let replaced = false;
    const patch = t.mock.method(fs, 'open', async (...args) => {
      const file = await open(...args);
      if (args[0] !== path) return file;
      const read = file.read.bind(file);
      file.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (!replaced && result.bytesRead > 0) {
          await replace(path);
          replaced = true;
        }
        return result;
      };
      return file;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(readFeatureSnapshot(path, binding), invalid);
      assert.equal(replaced, true);
    } finally {
      patch.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
