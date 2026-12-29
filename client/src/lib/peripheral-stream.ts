import { PeripheralConsent, type PeripheralBlockReason } from "./peripheral-consent.ts";

export const PERIPHERAL_PENDING_LIMIT = 4;

export type PeripheralSample =
  | { readonly format: "rgba8"; readonly width: number; readonly height: number; readonly bytes: Uint8Array }
  | { readonly format: "pcm-s16le"; readonly sampleRate: number; readonly bytes: Uint8Array };

export interface PeripheralStream {
  produce(): "queued" | "full" | "detached";
  read(): PeripheralSample | undefined;
  stop(): void;
  audit(): Readonly<{ queued: number; delivered: number; discarded: number; detached: boolean }>;
}

type OpenResult = { readonly allowed: true; readonly channel: PeripheralStream } |
  { readonly allowed: false; readonly reason: PeripheralBlockReason | "unsupported-kind" };

function syntheticAudio(): PeripheralSample {
  const bytes = new Uint8Array(320);
  const pcm = new DataView(bytes.buffer);
  for (let index = 0; index < 160; index++) {
    pcm.setInt16(index * 2, index % 20 < 10 ? 4096 : -4096, true);
  }
  return { format: "pcm-s16le", sampleRate: 8000, bytes };
}

function syntheticVideo(): PeripheralSample {
  const canvas = document.createElement("canvas");
  canvas.width = 2;
  canvas.height = 2;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Synthetic canvas context unavailable");
  context.fillStyle = "#ff0000";
  context.fillRect(0, 0, 2, 1);
  context.fillStyle = "#0000ff";
  context.fillRect(0, 1, 2, 1);
  const { data } = context.getImageData(0, 0, 2, 2);
  return { format: "rgba8", width: 2, height: 2, bytes: new Uint8Array(data) };
}

export function openPeripheralStream(
  consent: PeripheralConsent, deviceId: string, ownerId: string, options: { expiresAt?: number } = {},
): OpenResult {
  const grant = consent.acquire(deviceId, ownerId, options);
  if (!grant.allowed) return grant;
  const { lease } = grant;
  const kind = consent.kind(lease.deviceId);
  if (kind !== "camera" && kind !== "microphone") {
    consent.releaseLease(lease);
    return { allowed: false, reason: "unsupported-kind" };
  }

  const pending: PeripheralSample[] = [];
  let queued = 0;
  let delivered = 0;
  let discarded = 0;
  let detached = false;

  function detach(): void {
    detached = true;
    discarded += pending.length;
    pending.length = 0;
  }

  function live(): boolean {
    if (detached) return false;
    if (!consent.gate(lease).allowed) detach();
    return !detached;
  }

  function stop(): void {
    detach();
    consent.releaseLease(lease);
  }

  if (!consent.occupancy.onDetach(lease, detach)) {
    consent.releaseLease(lease);
    return { allowed: false, reason: "released" };
  }

  const channel: PeripheralStream = {
    produce() {
      if (!live()) return "detached";
      if (pending.length >= PERIPHERAL_PENDING_LIMIT) return "full";
      let sample: PeripheralSample;
      try {
        sample = kind === "camera" ? syntheticVideo() : syntheticAudio();
      } catch (error) {
        stop();
        throw error;
      }
      if (!live()) return "detached";
      if (pending.length >= PERIPHERAL_PENDING_LIMIT) return "full";
      pending.push(sample);
      queued++;
      return "queued";
    },
    read() {
      if (!live()) return undefined;
      const sample = pending.shift();
      if (sample) delivered++;
      return sample;
    },
    stop,
    audit() {
      return { queued, delivered, discarded, detached };
    },
  };
  return { allowed: true, channel: Object.freeze(channel) };
}
