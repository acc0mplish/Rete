import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { createTesseractDetector } from './tesseract-detector.mjs';
import { encodePpm } from './ocr-ppm.mjs';

const MAX_PIXELS = 4_194_304;
const MAX_AXIS = 8192;

function rgbaImage(width, height, pixels) {
  return { width, height, data: Uint8ClampedArray.from(pixels) };
}

function parseP6(output) {
  assert.ok(output instanceof Uint8Array, 'P6 output must be a byte array');
  const bytes = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  const prefix = bytes.subarray(0, Math.min(bytes.length, 64)).toString('latin1');
  // PPM permits any ASCII whitespace between header tokens and before the raster.
  const match = /^P6[ \t\r\n\f\v]+(\d+)[ \t\r\n\f\v]+(\d+)[ \t\r\n\f\v]+(\d+)[ \t\r\n\f\v]/.exec(prefix);
  assert.ok(match, 'P6 header must separate its tokens with whitespace');
  return {
    bytes,
    width: Number(match[1]),
    height: Number(match[2]),
    max: Number(match[3]),
    raster: bytes.subarray(match[0].length),
  };
}

function getEncoder() {
  return encodePpm;
}

const missingExecutable = path.join(
  os.tmpdir(),
  `rete-missing-tesseract-${process.pid}-${Date.now()}.bin`,
);

test('encodePpm emits valid binary P6 bytes', () => {
  const out = getEncoder()(rgbaImage(2, 1, [255, 0, 0, 255, 0, 255, 0, 255]));
  const parsed = parseP6(out);
  assert.equal(parsed.bytes[0], 0x50); // P
  assert.equal(parsed.bytes[1], 0x36); // 6
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 1);
  assert.equal(parsed.max, 255);
  assert.equal(parsed.raster.length, 2 * 1 * 3);
  assert.deepEqual([...parsed.raster], [255, 0, 0, 0, 255, 0]);
});

test('P6 keeps raster whitespace bytes intact', () => {
  const out = getEncoder()(rgbaImage(2, 1, [32, 10, 9, 255, 13, 32, 255, 255]));
  const parsed = parseP6(out);
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 1);
  assert.deepEqual([...parsed.raster], [32, 10, 9, 13, 32, 255]);
});

test('transparent pixels are composited over white', () => {
  const out = getEncoder()(
    rgbaImage(4, 1, [
      255, 0, 0, 255,
      0, 0, 0, 0,
      0, 0, 255, 128,
      10, 20, 30, 255,
    ]),
  );
  const parsed = parseP6(out);
  assert.equal(parsed.raster.length, 12);
  assert.deepEqual(
    [...parsed.raster],
    [255, 0, 0, 255, 255, 255, 127, 127, 255, 10, 20, 30],
  );
});

test('encoding leaves the input image untouched', () => {
  const image = rgbaImage(2, 1, [1, 2, 3, 4, 250, 251, 252, 253]);
  const snapshot = Uint8ClampedArray.from(image.data);
  const out = getEncoder()(image);
  assert.equal(image.width, 2);
  assert.equal(image.height, 1);
  assert.deepEqual(image.data, snapshot);
  // Mutating the result must not write through to the source pixels.
  out.fill(0);
  assert.deepEqual(image.data, snapshot);
});

test('malformed dimensions are rejected', () => {
  const encode = getEncoder();
  const cases = [
    { width: 0, height: 1, data: new Uint8ClampedArray(0) },
    { width: 1, height: 0, data: new Uint8ClampedArray(0) },
    { width: -1, height: 1, data: new Uint8ClampedArray(0) },
    { width: 1.5, height: 1, data: new Uint8ClampedArray(6) },
    { width: Number.NaN, height: 1, data: new Uint8ClampedArray(4) },
    { width: 2, height: 2, data: new Uint8ClampedArray(5) },
    { width: 2, height: 2, data: new Uint8ClampedArray(9) },
    { width: MAX_AXIS + 1, height: 1, data: new Uint8ClampedArray((MAX_AXIS + 1) * 4) },
    { width: 2049, height: 2048, data: new Uint8ClampedArray(2049 * 2048 * 4) },
  ];
  for (const { width, height, data } of cases) {
    assert.throws(() => encode({ width, height, data }), `expected ${width}x${height} to be rejected`);
  }
  assert.ok(2049 * 2048 > MAX_PIXELS);
});

test('invalid detector configuration is rejected', () => {
  const invalid = [
    undefined,
    null,
    {},
    { executable: 'tesseract', language: 'eng' },
    { executable: './tesseract', language: 'eng' },
    { executable: missingExecutable, language: '' },
    { executable: missingExecutable, language: 'deu' },
    { executable: missingExecutable, language: 'eng+deu' },
    { executable: 42, language: 'eng' },
  ];
  for (const config of invalid) {
    assert.throws(() => createTesseractDetector(config));
  }
  for (const language of ['eng', 'kor', 'kor+eng']) {
    const detector = createTesseractDetector({ executable: missingExecutable, language });
    assert.equal(typeof detector.detect, 'function');
  }
  // Executable-only config defaults to language "eng".
  const defaulted = createTesseractDetector({ executable: missingExecutable });
  assert.equal(typeof defaulted.detect, 'function');
});

test('a pre-aborted request rejects as aborted before using the executable', async () => {
  const detector = createTesseractDetector({ executable: missingExecutable, language: 'eng' });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => detector.detect(rgbaImage(1, 1, [255, 255, 255, 255]), controller.signal),
    (error) => {
      assert.ok(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));
      return true;
    },
  );
});

test('a missing executable rejects without leaking image content', async () => {
  const secret = 'RETE_SECRET_PIXEL_CONTENT_171';
  const chars = secret.padEnd(Math.ceil(secret.length / 3) * 3, '_');
  const data = new Uint8ClampedArray((chars.length / 3) * 4);
  for (let i = 0; i < chars.length / 3; i += 1) {
    data[i * 4] = chars.charCodeAt(i * 3);
    data[i * 4 + 1] = chars.charCodeAt(i * 3 + 1);
    data[i * 4 + 2] = chars.charCodeAt(i * 3 + 2);
    data[i * 4 + 3] = 255;
  }
  const image = { width: chars.length / 3, height: 1, data };
  const snapshot = Uint8ClampedArray.from(data);
  const detector = createTesseractDetector({ executable: missingExecutable, language: 'eng' });
  let failure = null;
  try {
    await detector.detect(image);
  } catch (error) {
    failure = error;
  }
  assert.ok(failure instanceof Error, 'detect must reject when the executable is missing');
  const exposed = [
    failure.message,
    failure.stack,
    JSON.stringify(failure, Object.getOwnPropertyNames(failure)),
  ].filter(Boolean).join('\n');
  assert.equal(exposed.includes(secret), false, 'error must not expose encoded pixels');
  assert.deepEqual(image.data, snapshot);
});
