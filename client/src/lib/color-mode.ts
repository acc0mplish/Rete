import type { Codec } from "./api";

// Free candidate in crates/rete-module/seeds/proposed-candidates.json.
export const COLOR_MODE_MODULE = "codec.color";
export const COLOR_MODE_TIER = "free";

export type ColorModeEvidence = {
  selectedCodec: Codec;
  connection: number | null;
  hasDecoder: boolean;
  hostCodecs?: readonly Codec[];
  requestedCodec: Codec | null;
  encoderCodec: Codec | null;
};

export type ColorModeAccess = {
  feature: unknown;
  policy: unknown;
  profile: string;
  ownersEnabled: boolean;
  runtimeEligible: boolean;
  tier: unknown;
};

export function colorModeAllowed(access: ColorModeAccess): boolean {
  return access.feature === "1" && access.policy === "allow" &&
    (access.profile === "full" || access.profile === "controller") &&
    access.ownersEnabled === true && access.runtimeEligible === true && access.tier === "free";
}

export function colorModeStatus(input: ColorModeEvidence) {
  const selected = input.selectedCodec === "av1High";
  const connected = input.connection !== null;
  const requested = connected ? input.requestedCodec : null;
  const reported = connected ? input.encoderCodec : null;
  const host = connected ? input.hostCodecs?.includes("av1High") ?? null : null;

  let reason: "connection" | "decoder" | "hostPending" | "hostMissing" |
    "requestPending" | "otherRequest" | "reportPending" | "otherEncoder" | null = null;
  if (selected) {
    if (!connected) reason = "connection";
    else if (!input.hasDecoder) reason = "decoder";
    else if (host === null) reason = "hostPending";
    else if (!host) reason = "hostMissing";
    else if (requested === null) reason = "requestPending";
    else if (requested !== "av1High") reason = "otherRequest";
    else if (reported === null) reason = "reportPending";
    else if (reported !== "av1High") reason = "otherEncoder";
  }

  return { selected, requested, reported, host, reason };
}
