import type { Codec, QualitySettings } from "./api";

interface QualityInput {
  fallback: QualitySettings;
  decoders: readonly Codec[];
  saved?: QualitySettings | null;
  policy?: QualitySettings | null;
  useSaved: boolean;
}

interface QualityResolution {
  source: "policy" | "device" | "global";
  quality: QualitySettings;
  stale: boolean;
}

const FRAME_RATES = [15, 24, 30, 60, 90, 120];
const SHORT_EDGES = [0, 720, 1080, 1440, 2160];
// AV1 High requires remote support that the local decoder list cannot establish.
const INITIAL_CODECS: readonly Codec[] = ["h264", "h265", "av1", "riv"];

function validQuality(settings: QualitySettings, decoders: readonly Codec[]): QualitySettings | null {
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return null;

  const { fps, bitrateKbps, maxShort, adaptive, codec } = settings;
  if (
    !FRAME_RATES.includes(fps) ||
    !Number.isInteger(bitrateKbps) || bitrateKbps < 500 || bitrateKbps > 100000 ||
    !SHORT_EDGES.includes(maxShort) ||
    typeof adaptive !== "boolean" ||
    !INITIAL_CODECS.includes(codec) || !decoders.includes(codec)
  ) return null;

  return { fps, bitrateKbps, maxShort, adaptive, codec };
}

export function resolveQuality({ fallback, decoders, saved, policy, useSaved }: QualityInput): QualityResolution | null {
  if (policy != null) {
    const quality = validQuality(policy, decoders);
    return quality ? { source: "policy", quality, stale: false } : null;
  }

  const triedSaved = useSaved && saved != null;
  if (triedSaved) {
    const quality = validQuality(saved, decoders);
    if (quality) return { source: "device", quality, stale: false };
  }

  const quality = validQuality(fallback, decoders);
  return quality ? { source: "global", quality, stale: triedSaved } : null;
}
