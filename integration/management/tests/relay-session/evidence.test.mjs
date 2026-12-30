import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('./summarize.mjs', import.meta.url));
const MARKER = 'synthetic-secret-marker';
const INVALID_CORPUS = 'corpus: invalid evidence';
const SKIP = typeof process.geteuid !== 'function' && 'requires POSIX corpus ownership';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), `rete-evidence-${MARKER}-`)));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  chmodSync(root, 0o700);
  const corpus = join(root, 'corpus');
  mkdirSync(corpus, { mode: 0o700 });
  chmodSync(corpus, 0o700);
  const generations = [];
  const frames = [];
  for (let generation = 1; generation <= 4; generation += 1) {
    const rounds = [64, 256].map((side) => {
      const payload = Buffer.from([generation, side / 64, 0]);
      writePrivate(join(corpus, `g${generation}-${side}.h264`), payload);
      frames.push({ generation, side, sha256: sha256(payload), bytes: payload.length });
      return { side, screenBytes: payload.length + 52, inputBytes: 46, elapsedUs: 2000 };
    });
    generations.push({
      generation, connectUs: 1000, handshakeUs: 3000, handshakeBytes: [101, 200, 52], rounds,
    });
  }
  const index = join(corpus, 'index.json');
  const indexText = JSON.stringify({ schemaVersion: 1, frames });
  writePrivate(index, indexText);
  const digest = sha256(indexText);
  const paths = ['quic', 'tls443'].map((carrier) => join(root, `${carrier}.json`));

  function writeReports(change = () => {}) {
    for (const [position, carrier] of ['quic', 'tls443'].entries()) {
      const report = {
        carrier, schemaVersion: 2, onlyLoopback: true, corpusSha256: digest,
        udp: carrier === 'quic' ? 'available' : 'blocked',
        generations: structuredClone(generations),
      };
      change(report);
      writePrivate(paths[position], JSON.stringify(report));
    }
  }

  writeReports();
  return {
    root, corpus, digest, paths, index, frame: join(corpus, 'g1-64.h264'), writeReports,
    run(overrides = {}) {
      const result = spawnSync(process.execPath, [CLI, ...paths], {
        cwd: root,
        env: { RETE_SESSION_CORPUS: corpus, RETE_SESSION_CORPUS_SHA256: digest, ...overrides },
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.ifError(result.error);
      assert.equal(result.signal, null);
      return result;
    },
  };
}

function writePrivate(path, contents) {
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

function assertRejected(result, diagnostic = INVALID_CORPUS) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trimEnd(), diagnostic);
}

test('relay evidence CLI accepts a private synthetic corpus', { skip: SKIP }, (t) => {
  const evidence = fixture(t);
  const result = evidence.run();
  assert.equal(result.stderr, '');
  assert.equal(result.status, 0);
  const metrics = {
    connections: 4, reconnects: 3, roundTrips: 8,
    screenBytes: 440, inputBytes: 368,
    meanHandshakeMs: 3, handshakeBytes: 1412,
    meanConnectMs: 1, meanRoundTripMs: 2, goodputMBps: 808 / 16000,
  };
  assert.deepEqual(JSON.parse(result.stdout), {
    corpusSha256: evidence.digest, quic: metrics, tls443: metrics,
  });
});

test('relay evidence CLI rejects mixed V1 and V2 reports', { skip: SKIP }, (t) => {
  const evidence = fixture(t);
  evidence.writeReports((report) => {
    if (report.carrier !== 'tls443') return;
    report.schemaVersion = 1;
    for (const generation of report.generations) {
      delete generation.handshakeUs;
      delete generation.handshakeBytes;
    }
  });
  assertRejected(evidence.run(), 'tls443 report: unexpected schema version');
});

test('relay evidence CLI rejects a different environment digest', { skip: SKIP }, (t) => {
  const evidence = fixture(t);
  assertRejected(evidence.run({ RETE_SESSION_CORPUS_SHA256: sha256(MARKER) }));
});

test('relay evidence CLI rejects invalid JSON without leaking diagnostics', { skip: SKIP }, async (t) => {
  await t.test('malformed QUIC report', (t) => {
    const evidence = fixture(t);
    writePrivate(evidence.paths[0], `{"secret":"${MARKER}",`);
    assertRejected(evidence.run(), 'quic report: invalid JSON or unreadable file');
  });
  await t.test('duplicate TLS report key', (t) => {
    const evidence = fixture(t);
    const path = evidence.paths[1];
    const valid = readFileSync(path, 'utf8');
    writePrivate(path, `{"carrier":"${MARKER}",${valid.slice(1)}`);
    assertRejected(evidence.run(), 'tls443 report: invalid JSON or unreadable file');
  });
});

test('relay evidence CLI rejects matching reports with wrong byte counts', { skip: SKIP }, async (t) => {
  for (const field of ['screenBytes', 'inputBytes']) {
    await t.test(field, (t) => {
      const evidence = fixture(t);
      evidence.writeReports((report) => { report.generations[0].rounds[0][field] += 1; });
      assertRejected(evidence.run());
    });
  }
});

test('relay evidence CLI rejects unsafe report paths privately', { skip: SKIP }, async (t) => {
  const cases = [
    ['group-writable report', (path) => chmodSync(path, 0o620)],
    ['hard-linked report', (path) => linkSync(path, path + '.link')],
    ['non-private parent', (_, folder) => chmodSync(folder, 0o755)],
    ['symlink parent', (_, folder, evidence, i) => {
      const alias = join(evidence.root, 'alias');
      symlinkSync(folder, alias);
      evidence.paths[i] = join(alias, 'report.json');
    }],
  ];
  for (const [i, carrier] of ['quic', 'tls443'].entries()) {
    for (const [label, change] of cases) {
      await t.test(`${carrier} ${label}`, (t) => {
        const evidence = fixture(t);
        const folder = join(evidence.root, carrier);
        mkdirSync(folder, { mode: 0o700 });
        const path = join(folder, 'report.json');
        writePrivate(path, readFileSync(evidence.paths[i]));
        evidence.paths[i] = path;
        change(path, folder, evidence, i);
        assertRejected(evidence.run(), `${carrier} report: invalid JSON or unreadable file`);
      });
    }
  }
});

test('relay evidence CLI rejects invalid corpus entries', { skip: SKIP }, async (t) => {
  const cases = [
    ['substituted index', ({ index }) => writePrivate(index, readFileSync(index, 'utf8') + '\n')],
    ['substituted frame with same length', ({ frame }) => writePrivate(frame, Buffer.from([0, 0, 0]))],
    ['missing frame', ({ frame }) => unlinkSync(frame)],
    ['extra entry', ({ corpus }) => writePrivate(join(corpus, MARKER), MARKER)],
    ['nonprivate directory mode', ({ corpus }) => chmodSync(corpus, 0o755)],
    ['nonprivate file mode', ({ frame }) => chmodSync(frame, 0o644)],
    ['hard-linked frame', ({ root, frame }) => linkSync(frame, join(root, MARKER))],
    ['symlink frame', ({ root, frame }) => {
      const target = join(root, MARKER);
      writePrivate(target, readFileSync(frame));
      unlinkSync(frame);
      symlinkSync(target, frame);
    }],
  ];
  for (const [label, change] of cases) {
    await t.test(label, (t) => {
      const evidence = fixture(t);
      change(evidence);
      assertRejected(evidence.run());
    });
  }
});
