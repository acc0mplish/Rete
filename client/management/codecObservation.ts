import type { Codec as ApiCodec } from "../src/lib/api.ts";

export type Codec = ApiCodec;
// Kept in step with CODEC_CHOICES and CODEC_LABEL in src/lib/codec.ts and src/lib/presets.ts.
export const CODEC_CHOICES = ["av1", "h265", "h264", "av1High", "riv"] as const satisfies readonly Codec[];
export const CODEC_LABELS: Readonly<Record<Codec, string>> = {
  h264: "H.264",
  h265: "H.265 / HEVC",
  av1: "AV1",
  av1High: "AV1 4:4:4",
  riv: "RIV",
};
export const FAILURE_CATEGORIES = [
  "bothMissing", "decoderMissing", "hostMissing", "encoderMissing", "probeFailed",
] as const satisfies readonly string[];
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export type CodecEvidence = {
  codec: Codec;
  supported: boolean;
  failureCategory: FailureCategory | null;
};

export type CodecObservation = {
  scopeRevision: number;
  deviceId: string;
  generation: number;
  evidence: CodecEvidence | null;
};

export type CodecObservationReader = {
  detail: (deviceId: string, signal: AbortSignal) => Promise<CodecObservation>;
};

const FIXTURE_ID = /^(?:test|fixture)-[a-z0-9][a-z0-9_-]{0,55}$/u;

function exactRecord(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || !fields.every(field => Object.hasOwn(value, field))) return false;
  return keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && descriptor !== undefined &&
      descriptor.enumerable === true && "value" in descriptor;
  });
}

export function codecObservationDevice(value: string): string | null {
  return FIXTURE_ID.exec(value)?.[0] === value ? value : null;
}

export function currentCodecObservation(
  value: unknown,
  scopeRevision: number,
  deviceId: string,
): CodecObservation | null {
  if (!exactRecord(value, ["scopeRevision", "deviceId", "generation", "evidence"])) return null;
  const { scopeRevision: actualScope, deviceId: actualDevice, generation, evidence } = value;
  if (actualScope !== scopeRevision || actualDevice !== deviceId ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation <= 0) return null;
  let snapshot: CodecEvidence | null = null;
  if (evidence !== null) {
    if (!exactRecord(evidence, ["codec", "supported", "failureCategory"])) return null;
    const { codec, supported, failureCategory } = evidence;
    if (typeof codec !== "string" || !CODEC_CHOICES.some(choice => choice === codec) ||
        typeof supported !== "boolean" || (typeof failureCategory !== "string" && failureCategory !== null) ||
        !(failureCategory === null || FAILURE_CATEGORIES.some(category => category === failureCategory)) ||
        (supported && failureCategory !== null)) return null;
    snapshot = Object.freeze({ codec: codec as Codec, supported,
      failureCategory: failureCategory as FailureCategory | null });
  }
  return Object.freeze({ scopeRevision, deviceId, generation, evidence: snapshot });
}
