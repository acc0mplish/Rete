export const width = 960;
export const height = 540;
export const durationMs = 2500;
export const eventIntervalMs = 250;
export const scenes = ["korean-editor", "animation"];

const textRegion = [24, 24, 440, 72];
const sentence = "한글 문서의 글자와 화면 품질을 비교합니다";
const markerY = height - 36;
const markerX = (slot) => 32 + 48 * slot;
const markerSlot = (timeMs) => Math.floor(timeMs / 32) % 8;

export function makeCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas.getContext("2d", { alpha: false, willReadFrequently: true });
}

export function render(context, scene, timeMs, eventIndex) {
  context.fillStyle = "#ededed";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#fff";
  context.fillRect(...textRegion);
  context.fillStyle = "#181818";
  context.font = "23px sans-serif";
  context.fillText("로컬 화면 품질 비교", 34, 52);
  const typed = scene === "korean-editor" ? sentence.slice(0, 2 * (eventIndex + 1)) : "움직이는 화면";
  context.fillText(typed, 34, 82);

  if (scene === "animation") {
    for (let index = 0; index < 48; index++) {
      const x = (index * 87 + timeMs * (0.15 + index % 5 / 10)) % width;
      const y = 112 + (index * 53 + eventIndex * 17) % 330;
      context.fillStyle = `hsl(${(index * 47 + eventIndex * 29) % 360} 75% 43%)`;
      context.fillRect(x, y, 34 + index % 36, 26 + index % 27);
    }
  }

  // A moving black/white marker exposes blank, stale, and repeated decoded pictures.
  context.fillStyle = "#101010";
  context.fillRect(16, markerY - 14, 384, 28);
  context.fillStyle = "#f5f5f5";
  context.fillRect(markerX(markerSlot(timeMs)) - 10, markerY - 10, 20, 20);
}

export function checkMarker(context, timeMs) {
  const strip = context.getImageData(16, markerY, 384, 1).data;
  for (let slot = 0; slot < 8; slot++) {
    const white = strip[(markerX(slot) - 16) * 4];
    if (slot === markerSlot(timeMs) ? white < 170 : white > 85) {
      throw new Error(`Blank, stale, or corrupt decoded picture at ${timeMs} ms (marker slot ${slot})`);
    }
  }
}

export function readText(context) {
  return context.getImageData(...textRegion).data;
}

export function meanLuminanceError(original, decoded) {
  let error = 0;
  for (let index = 0; index < original.length; index += 4) {
    error += Math.abs(
      0.2126 * (original[index] - decoded[index]) +
      0.7152 * (original[index + 1] - decoded[index + 1]) +
      0.0722 * (original[index + 2] - decoded[index + 2])
    );
  }
  return error / (original.length / 4);
}
