import { execFileSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Locate a local Tesseract with the English model, matching the browser fixture pattern. */
export function findEnglishTesseract(): string | undefined {
  const pathEnv = process.env.PATH ?? "";
  const names = process.platform === "win32" ? ["tesseract.exe", "tesseract.cmd", "tesseract"] : ["tesseract"];
  for (const directory of pathEnv.split(delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      try {
        accessSync(candidate, constants.X_OK);
        if (!statSync(candidate).isFile()) continue;
        const output = execFileSync(candidate, ["--list-langs"], {
          encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000,
        });
        if (output.split(/\r?\n/).slice(1).includes("eng")) return candidate;
      } catch {
        // Try the next PATH entry.
      }
    }
  }
  return undefined;
}

const DIGITS: Record<string, readonly string[]> = {
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
  "3": ["01110", "10001", "00001", "00110", "00001", "10001", "01110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
};

/** Render large bitmap digits on white pixels for a synthetic local Tesseract frame. */
export function syntheticDigitFrame(text: string): ImageData {
  const scale = 8;
  const padding = 24;
  const cell = 7 * scale;
  const width = padding * 2 + text.length * cell - 2 * scale;
  const height = padding * 2 + 7 * scale;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let index = 0; index < text.length; index++) {
    const glyph = DIGITS[text[index]!];
    if (!glyph) throw new RangeError("Unsupported synthetic digit");
    for (let row = 0; row < 7; row++) {
      for (let column = 0; column < 5; column++) {
        if (glyph[row]![column] !== "1") continue;
        const left = padding + index * cell + column * scale;
        const top = padding + row * scale;
        for (let y = top; y < top + scale; y++) {
          for (let x = left; x < left + scale; x++) {
            const offset = (y * width + x) * 4;
            data[offset] = 0;
            data[offset + 1] = 0;
            data[offset + 2] = 0;
            data[offset + 3] = 255;
          }
        }
      }
    }
  }
  return { width, height, data } as unknown as ImageData;
}
