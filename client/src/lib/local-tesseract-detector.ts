import type { PlatformOfflineTextDetector } from "./offline-ocr-provider.ts";

/**
 * Local Tesseract OCR configuration.
 *
 * The executable and optional tessdata directory must be absolute host paths;
 * the product never discovers a global engine, downloads a model, or falls back
 * to remote recognition. `run` is the host-injection seam for executing the
 * local process (for example a Tauri/web bridge). When omitted, the detector
 * uses Node's `child_process` only if the current runtime exposes it.
 */
export type LocalTesseractLanguage = "eng" | "kor" | "kor+eng";

export type LocalTesseractInvocation = Readonly<{
  executable: string;
  args: readonly string[];
  input: Uint8Array;
  signal?: AbortSignal;
}>;

/** Executes one local Tesseract invocation and resolves its UTF-8 stdout. */
export type LocalTesseractRunner = (invocation: LocalTesseractInvocation) => Promise<string>;

export type LocalTesseractConfig = Readonly<{
  executable: string;
  language?: LocalTesseractLanguage;
  /** Absolute tessdata directory containing `<language>.traineddata`. */
  modelPath?: string;
  run?: LocalTesseractRunner;
}>;

const MAX_DIMENSION = 8192;
const MAX_PIXELS = 4_194_304;

function isLanguage(value: unknown): value is LocalTesseractLanguage {
  return value === "eng" || value === "kor" || value === "kor+eng";
}

function isAbsoluteLocalPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return false;
  if (value.includes("\0") || value.includes("\n") || value.includes("\r")) return false;
  return (value.startsWith("/") && value.length > 1) ||
    /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
}

function isSharedBuffer(buffer: ArrayBufferLike): boolean {
  if (typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer) return true;
  const tag = Object.prototype.toString.call(buffer);
  return tag === "[object SharedArrayBuffer]" ||
    (!!buffer && typeof (buffer as { constructor?: { name?: unknown } }).constructor?.name === "string" &&
      (buffer as { constructor?: { name?: string } }).constructor?.name === "SharedArrayBuffer");
}

function abortError(): Error {
  const error = new Error("Tesseract aborted");
  error.name = "AbortError";
  return error;
}

function defaultNodeRunner(): LocalTesseractRunner | undefined {
  const proc = (globalThis as {
    process?: { getBuiltinModule?: (id: string) => unknown };
  }).process;
  if (!proc || typeof proc.getBuiltinModule !== "function") return undefined;
  let childProcess: unknown;
  try {
    childProcess = proc.getBuiltinModule("node:child_process");
  } catch {
    return undefined;
  }
  const execFile = (childProcess as { execFile?: unknown } | null)?.execFile;
  if (typeof execFile !== "function") return undefined;
  return ({ executable, args, input, signal }) => new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    let settled = false;
    const finish = (run: () => void) => {
      if (settled) return;
      settled = true;
      run();
    };
    type Child = {
      stdin?: { on?: (event: string, listener: () => void) => void; end?: (data: Uint8Array) => void };
      kill?: (signal?: string) => void;
    };
    let child: Child | undefined;
    try {
      child = (execFile as (
        file: string, args: readonly string[], options: object,
        callback: (error: unknown, stdout: unknown) => void,
      ) => Child)(
        executable, [...args],
        { signal, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 65536, shell: false, encoding: "utf8" },
        (error: unknown, stdout: unknown) => {
          const failure = error as { name?: unknown; code?: unknown } | null | undefined;
          if (signal?.aborted || failure?.name === "AbortError" || failure?.code === "ABORT_ERR") {
            finish(() => reject(abortError()));
          } else if (failure) {
            finish(() => reject(new Error("Tesseract OCR failed")));
          } else if (typeof stdout !== "string") {
            finish(() => reject(new Error("Tesseract OCR failed")));
          } else {
            finish(() => resolve(stdout));
          }
        },
      );
    } catch {
      reject(new Error("Tesseract OCR failed"));
      return;
    }
    try {
      child?.stdin?.on?.("error", () => {});
      child?.stdin?.end?.(input);
    } catch {
      try {
        child?.kill?.("SIGKILL");
      } catch {
        // The child process is already gone.
      }
      finish(() => reject(new Error("Tesseract OCR failed")));
    }
  });
}

/**
 * Encode RGBA pixels as a binary P6 PPM with alpha composited over white.
 * The input image is never modified and the returned bytes are owned by the caller.
 */
export function encodeTesseractPpm(image: { width: number; height: number; data: Uint8ClampedArray }): Uint8Array {
  if (image === null || typeof image !== "object") throw new TypeError("image must be an object");
  const { width, height, data } = image;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)) {
    throw new TypeError("width and height must be safe integers");
  }
  if (width <= 0 || height <= 0 || width > MAX_DIMENSION || height > MAX_DIMENSION) {
    throw new RangeError("width and height are out of range");
  }
  if (width * height > MAX_PIXELS) throw new RangeError("image is too large");
  if (!(data instanceof Uint8ClampedArray)) throw new TypeError("image.data must be a Uint8ClampedArray");
  if (isSharedBuffer(data.buffer)) throw new TypeError("image.data must not use a SharedArrayBuffer");
  if (data.length !== width * height * 4) throw new RangeError("image.data has an invalid length");

  const header = new TextEncoder().encode(`P6\n${width} ${height}\n255\n`);
  const output = new Uint8Array(header.length + width * height * 3);
  output.set(header, 0);
  let out = header.length;
  for (let index = 0; index < data.length; index += 4) {
    const alpha = data[index + 3];
    if (alpha === 255) {
      output[out++] = data[index];
      output[out++] = data[index + 1];
      output[out++] = data[index + 2];
    } else if (alpha === 0) {
      output[out++] = 255;
      output[out++] = 255;
      output[out++] = 255;
    } else {
      const inverse = 255 - alpha;
      output[out++] = (data[index] * alpha + 255 * inverse + 127) / 255 | 0;
      output[out++] = (data[index + 1] * alpha + 255 * inverse + 127) / 255 | 0;
      output[out++] = (data[index + 2] * alpha + 255 * inverse + 127) / 255 | 0;
    }
  }
  return output;
}

/**
 * Build the trusted offline detector for a configured local Tesseract engine.
 * Invalid configuration or a runtime without a local executor throws so the
 * product can fail closed instead of advertising synthetic recognition.
 */
export function createLocalTesseractDetector(config: LocalTesseractConfig): PlatformOfflineTextDetector {
  if (!config || typeof config !== "object") throw new TypeError("Missing local Tesseract configuration");
  const { executable, modelPath } = config;
  const language = config.language ?? "eng";
  if (!isAbsoluteLocalPath(executable)) throw new TypeError("Tesseract executable path must be absolute");
  if (!isLanguage(language)) throw new RangeError("Unsupported Tesseract language");
  if (modelPath !== undefined && !isAbsoluteLocalPath(modelPath)) {
    throw new TypeError("Tesseract model path must be absolute");
  }
  if (config.run !== undefined && typeof config.run !== "function") throw new TypeError("Tesseract runner must be a function");
  const runner = config.run ?? defaultNodeRunner();
  if (!runner) throw new Error("Local Tesseract runner unavailable");
  const args = Object.freeze([
    "stdin", "stdout",
    ...(modelPath !== undefined ? ["--tessdata-dir", modelPath] : []),
    "-l", language, "--psm", "6",
  ]);
  return Object.freeze({
    async detect(image: ImageData, signal?: AbortSignal) {
      signal?.throwIfAborted();
      if (!image || typeof image !== "object") throw new TypeError("Missing image");
      const input = encodeTesseractPpm(image);
      try {
        signal?.throwIfAborted();
        const output = await runner({ executable, args, input, signal });
        signal?.throwIfAborted();
        if (typeof output !== "string") throw new Error("Tesseract OCR failed");
        const rawValue = output.trim();
        return rawValue ? [{ rawValue }] : [];
      } finally {
        input.fill(0);
      }
    },
  });
}
