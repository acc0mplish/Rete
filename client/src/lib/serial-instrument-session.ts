import { readUsbMeasurement } from "./usb-passthrough.ts";
import {
  createSerialPreview, serialPreviewStatus, unsupportedReason, updateSerialPreview,
  type SerialPreviewEvent, type SerialPreviewGates,
} from "./usb-preview-policy.ts";

export const generatedSerialInstrument = Object.freeze({ kind: "syntheticSerialInstrument" } as const);
const maxFrameBytes = 64;

// Check the wire spelling before Number can round fractions or JSON can collapse duplicate keys.
const reading = '"milliunits" *: *(-?(?:0|[1-9][0-9]{0,9}))';
const voltage = '"unit" *: *"volt"';
const wireFrame = new RegExp("^ *\\{ *(?:" + reading + " *, *" + voltage +
  "|" + voltage + " *, *" + reading + ") *\\} *$");

function readFrame(frame: string) {
  const match = wireFrame.exec(frame);
  if (!match) return undefined;
  return readUsbMeasurement({ milliunits: Number(match[1] ?? match[2]), unit: "volt" });
}

export function createSerialInstrumentSession(session: string, gates: SerialPreviewGates) {
  let state = createSerialPreview(session, gates);
  let frame = "";
  let dropping = false;

  function clearFrame() {
    frame = "";
    dropping = false;
  }

  function apply(event: SerialPreviewEvent) {
    const previous = state.attachment;
    state = updateSerialPreview(state, event);
    if (event.type !== "sample" && previous !== state.attachment) clearFrame();
  }

  function generation() {
    return state.attachment?.generation;
  }

  return {
    attach(device: unknown) {
      // The fixture registers this one descriptor by identity. A matching kind is insufficient.
      if (state.attachment) return undefined;
      if (device !== generatedSerialInstrument) {
        state = { ...state, rejectedDevice: unsupportedReason(device) };
        return undefined;
      }
      apply({ type: "attach", device: generatedSerialInstrument });
      return generation();
    },
    update(event: Exclude<SerialPreviewEvent, { type: "attach" | "sample" }>) {
      if (!event || typeof event !== "object") return;
      const type = event.type;
      switch (type) {
        case "session":
          apply({ type, session: event.session });
          break;
        case "gates":
          apply({ type, gates: event.gates });
          break;
        case "approve":
        case "unplug":
        case "revoke":
          apply({ type, generation: event.generation });
      }
    },
    status() {
      const status = serialPreviewStatus(state);
      if (status.state !== "active") return status;
      const measurement = readUsbMeasurement(status.measurement);
      return { state: status.state, measurement };
    },
    ingest(generation: symbol, bytes: Uint8Array) {
      if (state.attachment?.generation !== generation || state.attachment.state !== "active") return;
      for (const byte of bytes) {
        if (byte === 10) {
          const measurement = dropping ? undefined : readFrame(frame);
          clearFrame();
          if (measurement) apply({ type: "sample", generation, measurement });
        } else if (byte < 32 || byte > 126 || frame.length === maxFrameBytes) {
          dropping = true;
        } else if (!dropping) {
          frame += String.fromCharCode(byte);
        }
      }
    },
  };
}
