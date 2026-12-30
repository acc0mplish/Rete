import { stylusCursor } from "./stylus-cursor.ts";
import type { StylusMetadata } from "./stylus-session.ts";
import type { StylusSample } from "./stylus.ts";

export type StylusApplicationInput = Readonly<{ gesture: number } & (
  | { phase: "down" | "move" | "up"; tool: "pen" | "eraser"; sample: Readonly<StylusSample> }
  | { phase: "cancel"; reason: Extract<StylusMetadata, { phase: "cancel" }>["reason"] }
)>;

export type StylusApplicationListener = (input: StylusApplicationInput) => void;

// The release sample has no contact button. Retain the tool of the last contact.
export function stylusApplicationInput(
  frame: StylusMetadata, lastContactTool: "pen" | "eraser" | null,
): StylusApplicationInput {
  const { gesture, phase } = frame;
  if (phase === "cancel") return Object.freeze({ gesture, phase, reason: frame.reason });
  const { x, y, pressure, tiltX, tiltY, buttons, contact } = frame.sample;
  const sample = Object.freeze({ x, y, pressure, tiltX, tiltY, buttons, contact });
  const tool = phase === "up" && lastContactTool ? lastContactTool : stylusCursor(sample).tool;
  return Object.freeze({ gesture, phase, tool, sample });
}
