// Opt-in terminal graphics viewer for Kitty and Sixel output. It reuses the
// existing terminal surface, RGB encoder and viewport coordinate mapping. It
// does not import xterm, open a network connection or start a shell.
import { createTerminalSurface } from "../../lib/terminal-surface.ts";
import type {
  TerminalCapabilities,
  TerminalEligibility,
  TerminalInputResult,
  TerminalLanguage,
  TerminalResult,
} from "../../lib/terminal-surface.ts";
import { createTerminalViewport } from "../../lib/terminal-viewport.ts";
import type { TerminalPoint, TerminalViewport } from "../../lib/terminal-viewport.ts";
import type { RgbFrame, TerminalSize } from "../../lib/terminal-graphics.ts";

export interface TerminalViewerState {
  readonly access: TerminalEligibility;
  readonly capabilities: TerminalCapabilities;
}

export interface TerminalViewerOptions {
  // Live state is read on attach, on every render and on every input.
  readonly readState: () => TerminalViewerState;
  readonly writeGraphics: (graphics: string) => void;
  readonly writeInput?: (point: TerminalPoint) => void;
  readonly language?: TerminalLanguage;
}

export function createTerminalViewer(options: TerminalViewerOptions) {
  const surface = createTerminalSurface(options.readState, options.writeGraphics, options.language);
  return {
    attach(): TerminalResult {
      return surface.attach();
    },
    render(frame: RgbFrame, viewport?: TerminalViewport): TerminalResult {
      return surface.render(frame, viewport);
    },
    input(view: TerminalViewport, point: TerminalPoint): TerminalInputResult {
      const writeInput = options.writeInput?.bind(options);
      const result = surface.input(view, point);
      if (result.ok) writeInput?.(result.point);
      return result;
    },
    viewport(
      source: TerminalSize,
      display: TerminalSize,
      zoom?: number,
      origin?: TerminalPoint,
    ): TerminalViewport {
      return createTerminalViewport(source, display, zoom, origin);
    },
    revoke(): void {
      surface.revoke();
    },
  };
}

export type TerminalViewer = ReturnType<typeof createTerminalViewer>;
