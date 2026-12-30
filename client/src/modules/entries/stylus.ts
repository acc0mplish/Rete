import { createStylusChannel } from "../../lib/stylus-channel.ts";
import type { StylusControllerEndpoint, StylusSender } from "../../lib/stylus-channel.ts";
import { attachStylusInk } from "../../lib/stylus-ink.ts";
import { attachStylusSurface } from "../../lib/stylus-session.ts";
import type { StylusGate } from "../../lib/stylus.ts";
import type { StylusApplicationListener } from "../../lib/stylus-application.ts";

type LocalStylusGate = StylusGate & { device: object | null };

export function attachLocalStylus(
  surface: HTMLElement, gate: LocalStylusGate, canvas?: HTMLCanvasElement,
  listener?: StylusApplicationListener,
) {
  const { controller, host } = createStylusChannel(surface, listener);
  const ink = canvas ? attachStylusInk(canvas, host) : null;
  const endpoint: StylusControllerEndpoint = ink ? {
    bind(scope) {
      const send = controller.bind(scope);
      ink.sync();
      if (!send) return null;
      const forward: StylusSender = (frame) => {
        const accepted = send(frame);
        ink.sync();
        return accepted;
      };
      return forward;
    },
  } : controller;
  const session = attachStylusSurface(surface, gate, endpoint);
  return {
    reason: session.reason,
    updateGate: (next: LocalStylusGate) => {
      session.updateGate(next);
      ink?.sync();
    },
    dispose: () => {
      session.dispose();
      ink?.sync();
    },
    host,
    ink,
  };
}
