import { sessionPresetSettings } from "../../src/lib/presets.ts";
import { checkMarker, durationMs, eventIntervalMs, height, makeCanvas,
  meanLuminanceError, readText, render, scenes, width,
} from "./preset-scenes.js";
const presets = ["balanced", "saver", "document"];
const now = () => performance.now();
function requireResult(condition, message) {
  if (!condition) throw new Error(message);
}
function encoderConfig(candidate, settings) {
  return {
    codec: candidate, width, height, framerate: settings.fps,
    bitrate: settings.bitrateKbps * 1000, latencyMode: "realtime",
    ...(candidate.startsWith("avc1.") ? { avc: { format: "avc" } } : {}),
  };
}
async function chooseCodec(settings) {
  for (const codec of ["avc1.42001f", "vp8"]) {
    const decoder = await VideoDecoder.isConfigSupported({ codec, codedWidth: width, codedHeight: height });
    const encoders = await Promise.all(settings.map((preset) =>
      VideoEncoder.isConfigSupported(encoderConfig(codec, preset))));
    if (decoder.supported && encoders.every(({ supported }) => supported)) return codec;
  }
  throw new Error("No common supported WebCodecs AVC or VP8 encode/decode configuration");
}
async function waitUntil(deadline) {
  while (now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - now())));
  }
}
function percentile(samples, fraction) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const upper = Math.ceil(sorted.length * fraction) - 1;
  return fraction === 0.5 ? (sorted[upper] + sorted[Math.floor(sorted.length / 2)]) / 2 : sorted[upper];
}
async function measure(scene, preset, settings, codec) {
  const label = `${scene}/${preset}`;
  const source = makeCanvas();
  const output = makeCanvas();
  document.body.replaceChildren(output.canvas);
  const submitted = new Map();
  const encoded = new Set();
  const decoded = new Set();
  const eventSamples = [];
  let bytes = 0;
  let actualCodec;
  let failure;
  const fail = (error) => { failure ??= error; };
  const checkVisible = () => {
    const rect = output.canvas.getBoundingClientRect();
    requireResult(!document.hidden && output.canvas.isConnected &&
      getComputedStyle(output.canvas).visibility === "visible" && getComputedStyle(output.canvas).opacity === "1" &&
      rect.width === width && rect.height === height &&
      rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
    `${label}: output stream hidden or clipped`);
  };
  const onVisibility = () => {
    if (document.hidden) fail(new Error(`${label}: page became hidden`));
  };
  const decoder = new VideoDecoder({
    error: fail,
    output(frame) {
      try {
        checkVisible();
        const entry = submitted.get(frame.timestamp);
        requireResult(entry && encoded.has(frame.timestamp) && !decoded.has(frame.timestamp),
          `${label}: unexpected or duplicate decoded timestamp ${frame.timestamp}`);
        requireResult(frame.displayWidth === width && frame.displayHeight === height,
          `${label}: unexpected decoded dimensions`);
        output.drawImage(frame, 0, 0);
        const completedAt = now();
        checkMarker(output, entry.timeMs);
        decoded.add(frame.timestamp);
        if (entry.event) {
          eventSamples.push({
            eventIndex: entry.event.index, eventTimeMs: entry.event.timeMs,
            frameTimeMs: entry.timeMs, eventToFrameMs: completedAt - entry.event.startedAt,
            textMeanLuminanceError: meanLuminanceError(entry.original, readText(output)),
          });
          entry.original = null;
        }
      } catch (error) {
        fail(error);
      } finally {
        frame.close();
      }
    },
  });
  const encoder = new VideoEncoder({
    error: fail,
    output(chunk, metadata) {
      try {
        requireResult(submitted.has(chunk.timestamp) && !encoded.has(chunk.timestamp) &&
          chunk.byteLength > 0, `${label}: unexpected, duplicate, or empty encoded chunk`);
        if (metadata.decoderConfig) {
          actualCodec = metadata.decoderConfig.codec;
          requireResult(codec === "vp8" ? actualCodec === codec : actualCodec.startsWith("avc1."),
            `${label}: unexpected actual codec ${actualCodec}`);
          decoder.configure(metadata.decoderConfig);
        } else if (decoder.state === "unconfigured" && codec === "vp8") {
          actualCodec = codec;
          decoder.configure({ codec, codedWidth: width, codedHeight: height });
        }
        encoded.add(chunk.timestamp);
        bytes += chunk.byteLength;
        decoder.decode(chunk);
      } catch (error) {
        fail(error);
      }
    },
  });
  document.addEventListener("visibilitychange", onVisibility);
  try {
    checkVisible();
    encoder.configure(encoderConfig(codec, settings));
    const startedAt = now();
    const periodMs = 1000 / settings.fps;
    const expectedFrames = Math.ceil(durationMs * settings.fps / 1000);
    const expectedEvents = durationMs / eventIntervalMs;
    let eventIndex = -1;
    for (let index = 0; index < expectedFrames; index++) {
      const timeMs = index * 1000 / settings.fps;
      let event;
      if ((eventIndex + 1) * eventIntervalMs <= timeMs) {
        eventIndex++;
        const eventTimeMs = eventIndex * eventIntervalMs;
        await waitUntil(startedAt + eventTimeMs);
        event = { index: eventIndex, timeMs: eventTimeMs, startedAt: now() };
      }
      await waitUntil(startedAt + timeMs);
      if (failure) throw failure;
      checkVisible();
      render(source, scene, timeMs, eventIndex);
      const timestamp = Math.round(timeMs * 1000);
      submitted.set(timestamp, { timeMs, event, original: event && readText(source) });
      const frame = new VideoFrame(source.canvas, { timestamp, duration: Math.round(periodMs * 1000) });
      try {
        encoder.encode(frame, { keyFrame: index % settings.fps === 0 });
      } finally {
        frame.close();
      }
    }
    await waitUntil(startedAt + durationMs);
    const flushStart = now();
    await encoder.flush();
    const encoderFlushed = now();
    if (failure) throw failure;
    requireResult(actualCodec && encoded.size === expectedFrames,
      `${label}: encoder dropped frames (${encoded.size}/${expectedFrames})`);
    await decoder.flush();
    const finished = now();
    if (failure) throw failure;
    checkVisible();
    requireResult(decoded.size === expectedFrames,
      `${label}: decoder dropped frames (${decoded.size}/${expectedFrames})`);
    eventSamples.sort((a, b) => a.eventIndex - b.eventIndex);
    const samples = eventSamples.map(({ eventToFrameMs }) => eventToFrameMs);
    requireResult(samples.length === expectedEvents && eventSamples.every((sample, index) =>
      sample.eventIndex === index && sample.eventToFrameMs > 0 && sample.eventToFrameMs < 3000 &&
      sample.frameTimeMs >= sample.eventTimeMs && Number.isFinite(sample.textMeanLuminanceError) &&
      sample.textMeanLuminanceError >= 0 && sample.textMeanLuminanceError < 64),
    `${label}: invalid local latency or text samples`);
    const wallIntervalMs = finished - startedAt;
    const captureWallIntervalMs = flushStart - startedAt;
    const measuredFps = decoded.size * 1000 / wallIntervalMs;
    const measuredBitrateKbps = bytes * 8 / captureWallIntervalMs;
    requireResult(bytes > 0 && wallIntervalMs >= durationMs && wallIntervalMs < 7000 &&
      measuredFps > 0 && measuredFps <= settings.fps &&
      measuredBitrateKbps > 0 && measuredBitrateKbps < settings.bitrateKbps * 10,
    `${label}: invalid measured interval or rates`);
    return {
      scene, preset, codec: actualCodec, width, height, timelineMs: durationMs,
      requestedFps: settings.fps, requestedBitrateKbps: settings.bitrateKbps,
      presetMaxShort: settings.maxShort, measuredFps, measuredBitrateKbps, bytes,
      submittedFrames: submitted.size, encodedFrames: encoded.size, decodedUniqueFrames: decoded.size,
      captureWallIntervalMs, wallIntervalMs, encoderFlushMs: encoderFlushed - flushStart,
      decoderFlushMs: finished - encoderFlushed, latencyMedianMs: percentile(samples, 0.5),
      latencyP95Ms: percentile(samples, 0.95), eventSamples,
    };
  } finally {
    document.removeEventListener("visibilitychange", onVisibility);
    if (encoder.state !== "closed") encoder.close();
    if (decoder.state !== "closed") decoder.close();
    output.canvas.remove();
  }
}
export async function runBenchmark(firstPreset = 0) {
  requireResult(window.isSecureContext && window.VideoEncoder && window.VideoDecoder, "WebCodecs unavailable");
  const settings = presets.map((preset) => sessionPresetSettings(preset, "h264"));
  requireResult(settings.every(({ fps, bitrateKbps, maxShort }) =>
    Number.isInteger(fps) && fps > 0 && bitrateKbps > 0 && (!maxShort || height <= maxShort)),
  "Invalid preset cap or shared dimensions");
  const codec = await chooseCodec(settings);
  const results = [];
  const order = presets.map((_, index) => (firstPreset + index) % presets.length);
  for (const scene of scenes) {
    for (const index of order) results.push(await measure(scene, presets[index], settings[index], codec));
  }
  return { requestedCodec: codec, vp8Fallback: codec === "vp8", latencyScope: "local-event-to-decoded-canvas", results };
}
