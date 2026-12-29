import { encodeTerminalFrame, validRgbFrame } from "./terminal-graphics.ts";
import type { RgbFrame, TerminalProtocol } from "./terminal-graphics.ts";
import { sampleTerminalViewport } from "./terminal-viewport.ts";
import type { TerminalViewport } from "./terminal-viewport.ts";

export interface TerminalEligibility {
  readonly featureEnabled: boolean;
  readonly policyAllowed: boolean;
  readonly tier: "free" | "other";
  readonly senderCapable: boolean;
  readonly receiverCapable: boolean;
  readonly userApproved: boolean;
}

export interface TerminalCapabilities {
  readonly outputIsTty: boolean;
  readonly route: "direct" | "multiplexed" | "unknown";
  readonly kittyConfirmed: boolean;
  readonly sixelConfirmed: boolean;
}

const messages = {
  "not-eligible": { en: "Terminal graphics access denied.", ko: "터미널 그래픽 접근이 허용되지 않았습니다." },
  revoked: { en: "Terminal graphics access was revoked.", ko: "터미널 그래픽 접근이 철회되었습니다." },
  multiplexed: {
    en: "Graphics forwarding through tmux or another multiplexer is unsupported.",
    ko: "tmux 등 터미널 멀티플렉서의 그래픽 전달은 지원하지 않습니다.",
  },
  unsupported: {
    en: "Direct TTY support for Kitty or Sixel has not been confirmed.",
    ko: "직접 연결된 TTY의 Kitty 또는 Sixel 지원이 확인되지 않았습니다.",
  },
  "invalid-frame": { en: "Invalid RGB frame or viewport.", ko: "RGB 프레임 또는 표시 영역이 잘못되었습니다." },
} as const;

type TerminalFailure = keyof typeof messages;
type TerminalRejection = {
  readonly ok: false;
  readonly reason: TerminalFailure;
  readonly message: string;
};
type TerminalResult = { readonly ok: true; readonly protocol: TerminalProtocol } | TerminalRejection;

export type TerminalLanguage = "en" | "ko";

function rejected(reason: TerminalFailure, language: TerminalLanguage): TerminalRejection {
  return { ok: false, reason, message: messages[reason][language] };
}

export function selectTerminalProtocol(
  caps: TerminalCapabilities, language: TerminalLanguage = "en",
): TerminalResult {
  if (caps.route === "multiplexed") return rejected("multiplexed", language);
  if (caps.route === "direct" && caps.outputIsTty === true) {
    if (caps.kittyConfirmed === true) return { ok: true, protocol: "kitty" };
    if (caps.sixelConfirmed === true) return { ok: true, protocol: "sixel" };
  }
  return rejected("unsupported", language);
}

function eligible(access: TerminalEligibility): boolean {
  return access.featureEnabled === true && access.policyAllowed === true && access.tier === "free"
    && access.senderCapable === true && access.receiverCapable === true && access.userApproved === true;
}

// One surface per grant. Read current authorization and terminal evidence on
// every frame. The caller must revoke this surface when its grant is withdrawn.
export function createTerminalSurface(
  readState: () => { access: TerminalEligibility; capabilities: TerminalCapabilities },
  write: (graphics: string) => void,
  language: TerminalLanguage = "en",
) {
  let revoked = false;
  return {
    revoke() { revoked = true; },
    render(frame: RgbFrame, viewport?: TerminalViewport): TerminalResult {
      if (revoked) return rejected("revoked", language);
      const { access, capabilities } = readState();
      if (revoked) return rejected("revoked", language);
      if (!eligible(access)) return rejected("not-eligible", language);
      const selected = selectTerminalProtocol(capabilities, language);
      if (!selected.ok) return selected;
      if (!validRgbFrame(frame)) return rejected("invalid-frame", language);

      let displayFrame = frame;
      if (viewport) {
        try {
          displayFrame = sampleTerminalViewport(frame, viewport);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          return rejected("invalid-frame", language);
        }
      }
      const graphics = encodeTerminalFrame(selected.protocol, displayFrame);
      if (revoked) return rejected("revoked", language);
      write(graphics);
      return selected;
    },
  };
}
