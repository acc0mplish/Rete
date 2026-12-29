import type { Codec } from "./api";
import { bestCodec } from "./codec.ts";
import { colorModeAllowed, colorModeStatus, type ColorModeAccess } from "./color-mode.ts";

export type Bandwidth = "unknown" | "clear" | "congested";

export type TransitionEvidence =
  | { kind: "support"; decoders: readonly Codec[]; host?: readonly Codec[] }
  | { kind: "bandwidth"; value: Bandwidth }
  | { kind: "approval"; attempt: number; codec: Codec }
  | { kind: "report"; attempt: number; codec: Codec };

export type TransitionSample = TransitionEvidence & { connection: number; sequence: number };

const codecs: readonly Codec[] = ["av1High", "av1", "h265", "h264", "riv"];

function knownCodecs(input: readonly Codec[]): Codec[] {
  return Array.isArray(input) ? codecs.filter((codec) => input.includes(codec)) : [];
}

// One local, diagnostic-only model per connection. Samples carry their source
// sequence and attempt before delivery. A new connection uses a new model.
export function createAv1HighTransition(connection: number, access: ColorModeAccess) {
  access = { ...access };
  const included = access.feature === "1" && (access.profile === "full" || access.profile === "controller");
  const sequences = { support: 0, bandwidth: 0, approval: 0, report: 0 };
  let nextAttempt = 0;
  let selectionFloor = 0;
  const lossFloor = { support: 0, bandwidth: 0 };
  let attempt: number | null = null;
  let selected = false;
  let decoders: Codec[] = [];
  let host: Codec[] | undefined;
  let bandwidth: Bandwidth = "unknown";
  let requested: Codec | null = null;
  let reported: Codec | null = null;

  function clearAttempt() {
    sequences.approval = sequences.report = 0;
    attempt = null;
    requested = null;
    reported = null;
  }

  function supported(local: Codec[], remote: Codec[] | undefined) {
    return local.includes("av1High") && remote?.includes("av1High") === true;
  }

  function select(enable: boolean): number | null {
    selected = enable === true;
    clearAttempt();
    lossFloor.support = sequences.support;
    lossFloor.bandwidth = sequences.bandwidth;
    selectionFloor = Math.max(lossFloor.support, lossFloor.bandwidth);
    if (colorModeAllowed(access) && selected && supported(decoders, host) && bandwidth === "clear") attempt = ++nextAttempt;
    return attempt;
  }

  function setPolicy(policy: ColorModeAccess["policy"]) {
    access.policy = policy;
    if (!colorModeAllowed(access)) clearAttempt();
  }

  function sample(event: TransitionSample) {
    if (!event || event.connection !== connection || !Number.isSafeInteger(event.sequence)) return;
    const stream = event.kind;
    if (event.sequence <= 0) return;
    // A restore may arrive before the loss. Retire the affected attempt without
    // replacing newer availability or letting old attempts poison reselection.
    if (attempt !== null && (stream === "support" || stream === "bandwidth") &&
        event.sequence > lossFloor[stream] && event.sequence < sequences[stream]) {
      if (event.kind === "bandwidth" && event.value !== "clear") clearAttempt();
      if (event.kind === "support" && !supported(knownCodecs(event.decoders),
          event.host === undefined ? undefined : knownCodecs(event.host))) clearAttempt();
    }
    if (event.sequence <= sequences[stream]) return;
    switch (event.kind) {
      case "support":
        decoders = knownCodecs(event.decoders);
        host = event.host === undefined ? undefined : knownCodecs(event.host);
        if (!supported(decoders, host)) clearAttempt();
        break;
      case "bandwidth":
        bandwidth = event.value === "clear" || event.value === "congested" ? event.value : "unknown";
        if (bandwidth !== "clear") clearAttempt();
        break;
      case "approval":
        if (attempt === null || event.attempt !== attempt || event.sequence <= selectionFloor ||
            !codecs.includes(event.codec)) return;
        requested = event.codec;
        reported = null;
        break;
      case "report":
        if (attempt === null || event.attempt !== attempt || event.sequence <= selectionFloor ||
            !codecs.includes(event.codec)) return;
        if (requested === "av1High" && event.sequence > sequences.approval) reported = event.codec;
        break;
      default:
        return;
    }
    sequences[stream] = event.sequence;
  }

  function status() {
    const fallbackCodec = bestCodec(decoders, host);
    const diagnostic = {
      selectedCodec: selected ? "av1High" as const : fallbackCodec ?? "h264" as const,
      connection,
      hasDecoder: decoders.includes("av1High"),
      hostCodecs: host?.slice(),
      requestedCodec: requested,
      encoderCodec: reported,
    };
    const evidence = colorModeStatus(diagnostic);
    const reason = !included ? "buildExcluded"
      : access.ownersEnabled !== true || access.runtimeEligible !== true ? "runtimeDisabled"
      : access.policy !== "allow" ? "policyDenied"
      : access.tier !== "free" ? "entitlement"
      : !selected ? "selection"
      : evidence.reason === "decoder" || evidence.reason === "hostPending" || evidence.reason === "hostMissing"
        ? evidence.reason
      : bandwidth !== "clear" ? bandwidth === "congested" ? "congested" : "bandwidthPending"
      : attempt === null ? "selectAgain"
      : evidence.reason;
    return {
      diagnostic, reason, bandwidth,
      mode: reason === null ? "color" as const : "sdr" as const,
      fallbackCodec,
    };
  }

  return { select, setPolicy, sample, status };
}
