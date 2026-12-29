import type { StylusSample } from "./stylus.ts";

export type StylusCursor = {
  x: number;
  y: number;
  tool: "pen" | "eraser";
  barrel: boolean;
};

export function stylusCursor(sample: StylusSample): StylusCursor {
  return {
    x: sample.x,
    y: sample.y,
    tool: sample.buttons & 32 ? "eraser" : "pen",
    barrel: (sample.buttons & 2) !== 0,
  };
}
