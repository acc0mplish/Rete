import { createStylusChannel } from "../../lib/stylus-channel.ts";
import { attachStylusSurface } from "../../lib/stylus-session.ts";
import type { StylusGate } from "../../lib/stylus.ts";

type LocalStylusGate = StylusGate & { device: object | null };

export function attachLocalStylus(surface: HTMLElement, gate: LocalStylusGate) {
  const { controller, host } = createStylusChannel(surface);
  const session = attachStylusSurface(surface, gate, controller);
  return {
    reason: session.reason,
    updateGate: (next: LocalStylusGate) => session.updateGate(next),
    dispose: session.dispose,
    host,
  };
}
