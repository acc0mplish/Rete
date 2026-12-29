import type { Codec } from "./api";
import { codecDiagnostics } from "./codec-diagnostics.ts";

export type CodecEvidence = {
  selectedCodec?: Codec;
  requestedCodec: Codec | null;
  encoderCodec: Codec | null;
  hostCodecs?: Codec[];
};

export function codecProfile(settingsCodec: Codec, decoders: Codec[], evidence: CodecEvidence) {
  const selected = evidence.selectedCodec ?? settingsCodec;
  const { requestedCodec: requested, encoderCodec: encoder, hostCodecs } = evidence;
  const support = codecDiagnostics(decoders, hostCodecs).map(({ codec, local, remote }) => ({
    codec,
    // The store starts with an empty decoder list before probing finishes.
    controller: decoders.length === 0 ? null : local,
    host: remote,
  }));
  const selectedSupport = support.find(({ codec }) => codec === selected);
  const requestReason = requested === null ? "requestMissing"
    : requested === selected ? "selectedRequested"
    : selectedSupport?.controller === false && selectedSupport.host === false ? "bothMissing"
    : selectedSupport?.controller === false ? "decoderMissing"
    : selectedSupport?.host === false ? "hostMissing"
    : "requestChanged";
  const encoderReason = encoder === null ? "encoderMissing"
    : requested === null ? "encoderWithoutRequest"
    : encoder === requested ? "encoderMatches"
    : "encoderChanged";
  return { selected, requested, encoder, support, requestReason, encoderReason } as const;
}

export type CodecProfile = ReturnType<typeof codecProfile>;
