import type { Codec } from "./api";
import { CODEC_CHOICES, codecUsable } from "./codec.ts";

export function codecDiagnostics(
  decoders: Codec[],
  hostCodecs?: Codec[],
): Array<{ codec: Codec; local: boolean; remote: boolean | null; selectable: boolean }> {
  return CODEC_CHOICES.map((codec) => ({
    codec,
    local: decoders.includes(codec),
    remote: hostCodecs?.includes(codec) ?? null,
    selectable: codecUsable(codec, decoders, hostCodecs),
  }));
}
