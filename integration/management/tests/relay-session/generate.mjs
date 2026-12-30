import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const sizes = [64, 256];
const maxSampleBytes = 30_000;

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function requirePrivateDirectory(directory) {
  const info = lstatSync(directory);
  assert(
    info.isDirectory() &&
      (info.mode & 0o7777) === 0o700 &&
      info.uid === process.geteuid() &&
      realpathSync(directory) === directory,
    'Expected a canonical directory owned by the effective user with mode 0700',
  );
}

function runFfmpeg(operation, args, input) {
  const result = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args],
    { input, shell: false, maxBuffer: 1024 * 1024, timeout: 30_000 },
  );
  assert(!result.error && result.status === 0, `ffmpeg ${operation} failed`);
  return result.stdout;
}

function encodeSample(generation, side) {
  const half = side / 2;
  const lumaBytes = side * side;
  const markerX = ((generation - 1) % 2) * half;
  const markerY = Math.floor((generation - 1) / 2) * half;
  const pixels = Buffer.alloc(lumaBytes * 3 / 2, 128);
  pixels.fill(16, 0, lumaBytes);
  for (let row = markerY; row < markerY + half; row += 1) {
    const start = row * side + markerX;
    pixels.fill(235, start, start + half);
  }

  const sample = runFfmpeg('encode', [
    '-protocol_whitelist', 'pipe',
    '-f', 'rawvideo', '-pixel_format', 'yuv420p',
    '-video_size', `${side}x${side}`, '-framerate', '1', '-i', 'pipe:0',
    '-frames:v', '1', '-c:v', 'libx264', '-preset', 'ultrafast',
    '-qp', '0', '-g', '1', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-x264-params', 'annexb=1:open-gop=0',
    '-f', 'h264', 'pipe:1',
  ], pixels);
  assert(sample.length > 0 && sample.length <= maxSampleBytes, 'Invalid sample size');

  const decoded = runFfmpeg('decode', [
    '-protocol_whitelist', 'pipe',
    '-threads', '1', '-f', 'h264', '-i', 'pipe:0',
    '-c:v', 'rawvideo', '-threads', '1', '-pix_fmt', 'yuv420p',
    '-f', 'rawvideo', 'pipe:1',
  ], sample);
  assert(decoded.equals(pixels), `Decoded pixels differ for g${generation}-${side}`);
  for (let quadrant = 0; quadrant < 4; quadrant += 1) {
    const x = (quadrant % 2) * half + side / 4;
    const y = Math.floor(quadrant / 2) * half + side / 4;
    assert(
      decoded[y * side + x] === (quadrant === generation - 1 ? 235 : 16),
      `Wrong marker geometry for g${generation}-${side}`,
    );
  }
  return sample;
}

function writePrivateFile(directory, name, bytes) {
  const path = join(directory, name);
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  assert((lstatSync(path).mode & 0o7777) === 0o600, 'Expected file mode 0600');
}

function generate(directory) {
  assert(
    directory && isAbsolute(directory) && resolve(directory) === directory,
    'Expected one canonical absolute path to a new corpus directory',
  );
  const parent = dirname(directory);
  requirePrivateDirectory(parent);
  process.umask(0o077);
  mkdirSync(directory, { mode: 0o700 });
  requirePrivateDirectory(directory);

  const frames = [];
  for (let generation = 1; generation <= 4; generation += 1) {
    for (const side of sizes) {
      const sample = encodeSample(generation, side);
      writePrivateFile(directory, `g${generation}-${side}.h264`, sample);
      frames.push({ generation, side, sha256: sha256(sample), bytes: sample.length });
    }
  }
  const index = Buffer.from(`${JSON.stringify({ schemaVersion: 1, frames })}\n`);
  writePrivateFile(directory, 'index.json', index);
  process.stdout.write(`${sha256(index)}\n`);
}

try {
  assert(process.argv.length === 3, 'Expected exactly one output directory argument');
  generate(process.argv[2]);
} catch (error) {
  process.stderr.write(`Corpus generation failed: ${error.code ?? error.name}\n`);
  process.exitCode = 1;
}
