import assert from "node:assert/strict";
import test from "node:test";
import {
  createLocalTesseractDetector,
  encodeTesseractPpm,
  type LocalTesseractInvocation,
} from "../src/lib/local-tesseract-detector.ts";
import { findEnglishTesseract, syntheticDigitFrame } from "./fixtures/tesseract-synthetic.ts";

function rgbaImage(width: number, height: number, pixels: number[]) {
  return { width, height, data: Uint8ClampedArray.from(pixels) } as unknown as ImageData;
}

function parseP6(output: Uint8Array) {
  const bytes = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  const prefix = bytes.subarray(0, Math.min(bytes.length, 64)).toString("latin1");
  const match = /^P6[ \t\r\n\f\v]+(\d+)[ \t\r\n\f\v]+(\d+)[ \t\r\n\f\v]+(\d+)[ \t\r\n\f\v]/.exec(prefix);
  assert.ok(match, "P6 header must separate tokens with whitespace");
  return {
    bytes,
    width: Number(match[1]),
    height: Number(match[2]),
    max: Number(match[3]),
    raster: bytes.subarray(match[0].length),
  };
}

const missingExecutable = "/rete-missing-tesseract/missing-bin";

test("encodeTesseractPpm emits valid binary P6 bytes and composites alpha over white", () => {
  const parsed = parseP6(encodeTesseractPpm(rgbaImage(2, 1, [255, 0, 0, 255, 0, 255, 0, 255])));
  assert.equal(parsed.bytes[0], 0x50);
  assert.equal(parsed.bytes[1], 0x36);
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 1);
  assert.equal(parsed.max, 255);
  assert.deepEqual([...parsed.raster], [255, 0, 0, 0, 255, 0]);

  const whitespace = parseP6(encodeTesseractPpm(rgbaImage(2, 1, [32, 10, 9, 255, 13, 32, 255, 255])));
  assert.deepEqual([...whitespace.raster], [32, 10, 9, 13, 32, 255]);

  const alpha = parseP6(encodeTesseractPpm(rgbaImage(4, 1, [
    255, 0, 0, 255,
    0, 0, 0, 0,
    0, 0, 255, 128,
    10, 20, 30, 255,
  ])));
  assert.deepEqual([...alpha.raster], [255, 0, 0, 255, 255, 255, 127, 127, 255, 10, 20, 30]);

  const source = rgbaImage(2, 1, [1, 2, 3, 4, 250, 251, 252, 253]);
  const snapshot = Uint8ClampedArray.from((source as unknown as { data: Uint8ClampedArray }).data);
  const encoded = encodeTesseractPpm(source as unknown as { width: number; height: number; data: Uint8ClampedArray });
  encoded.fill(0);
  assert.deepEqual((source as unknown as { data: Uint8ClampedArray }).data, snapshot);
});

test("encodeTesseractPpm rejects malformed images", () => {
  const cases = [
    { width: 0, height: 1, data: new Uint8ClampedArray(0) },
    { width: 1, height: 0, data: new Uint8ClampedArray(0) },
    { width: -1, height: 1, data: new Uint8ClampedArray(0) },
    { width: 1.5, height: 1, data: new Uint8ClampedArray(6) },
    { width: 2, height: 2, data: new Uint8ClampedArray(5) },
    { width: 8193, height: 1, data: new Uint8ClampedArray(8193 * 4) },
  ];
  for (const image of cases) {
    assert.throws(() => encodeTesseractPpm(image));
  }
  assert.throws(() => encodeTesseractPpm(null as never));
  assert.throws(() => encodeTesseractPpm({ width: 1, height: 1, data: [] as never }));
});

test("invalid local Tesseract configuration is rejected", () => {
  const invalid: unknown[] = [
    undefined,
    null,
    {},
    { executable: "tesseract", language: "eng" },
    { executable: "./tesseract", language: "eng" },
    { executable: missingExecutable, language: "" },
    { executable: missingExecutable, language: "deu" },
    { executable: missingExecutable, language: "eng+deu" },
    { executable: missingExecutable, modelPath: "models" },
    { executable: missingExecutable, run: "runner" },
  ];
  for (const config of invalid) {
    assert.throws(() => createLocalTesseractDetector(config as never));
  }
  for (const language of ["eng", "kor", "kor+eng"] as const) {
    const detector = createLocalTesseractDetector({
      executable: missingExecutable, language, run: async () => "",
    });
    assert.equal(typeof detector.detect, "function");
  }
});

test("configured runner receives executable, model directory, language and PPM payload", async () => {
  const invocations: LocalTesseractInvocation[] = [];
  let payload: Uint8Array | undefined;
  const detector = createLocalTesseractDetector({
    executable: "/opt/rete/bin/tesseract",
    modelPath: "/opt/rete/models",
    language: "kor+eng",
    run: async (invocation) => {
      invocations.push(invocation);
      payload = invocation.input.slice();
      return "  recognized text\n";
    },
  });
  const image = rgbaImage(2, 1, [255, 255, 255, 255, 0, 0, 0, 255]);
  const lines = await detector.detect(image, new AbortController().signal);
  assert.deepEqual(lines, [{ rawValue: "recognized text" }]);
  assert.equal(invocations.length, 1);
  assert.equal(invocations[0]!.executable, "/opt/rete/bin/tesseract");
  assert.deepEqual([...invocations[0]!.args], [
    "stdin", "stdout", "--tessdata-dir", "/opt/rete/models", "-l", "kor+eng", "--psm", "6",
  ]);
  assert.ok(payload);
  const parsed = parseP6(payload!);
  assert.equal(parsed.width, 2);
  assert.equal(parsed.height, 1);
  assert.ok(invocations[0]!.input.every((byte) => byte === 0), "encoded pixels are cleared after use");
});

test("empty output yields no lines and malformed output fails closed", async () => {
  const empty = createLocalTesseractDetector({
    executable: missingExecutable, run: async () => " \n",
  });
  assert.deepEqual(await empty.detect(rgbaImage(1, 1, [0, 0, 0, 255])), []);
  const malformed = createLocalTesseractDetector({
    executable: missingExecutable, run: async () => null as never,
  });
  await assert.rejects(() => malformed.detect(rgbaImage(1, 1, [0, 0, 0, 255])), /Tesseract OCR failed/);
  const failure = createLocalTesseractDetector({
    executable: missingExecutable, run: async () => { throw new Error("missing"); },
  });
  await assert.rejects(() => failure.detect(rgbaImage(1, 1, [0, 0, 0, 255])), /missing/);
});

test("pre-aborted and withdrawn recognition reject as aborted and clear retained bytes", async () => {
  let called = 0;
  const detector = createLocalTesseractDetector({
    executable: missingExecutable,
    run: async () => {
      called++;
      return "late";
    },
  });
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(() => detector.detect(rgbaImage(1, 1, [0, 0, 0, 255]), pre.signal),
    (error: unknown) => (error as { name?: unknown }).name === "AbortError");
  assert.equal(called, 0);

  const pending = Promise.withResolvers<string>();
  let retained: Uint8Array | undefined;
  const blocking = createLocalTesseractDetector({
    executable: missingExecutable,
    run: (invocation) => {
      retained = invocation.input;
      return pending.promise;
    },
  });
  const controller = new AbortController();
  const job = blocking.detect(rgbaImage(1, 1, [0, 0, 0, 255]), controller.signal);
  assert.ok(retained);
  controller.abort();
  pending.reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
  await assert.rejects(() => job, (error: unknown) => (error as { name?: unknown }).name === "AbortError");
  assert.ok(retained!.every((byte) => byte === 0));
});

const tesseract = findEnglishTesseract();

test("real local Tesseract recognizes a synthetic frame when available", {
  skip: tesseract ? false : "local Tesseract with eng required",
}, async () => {
  const detector = createLocalTesseractDetector({ executable: tesseract!, language: "eng" });
  const lines = await detector.detect(syntheticDigitFrame("12345"), new AbortController().signal);
  const recognized = lines.map(({ rawValue }) => rawValue).join("\n").replace(/\s+/g, "");
  assert.equal(recognized, "12345");
});
