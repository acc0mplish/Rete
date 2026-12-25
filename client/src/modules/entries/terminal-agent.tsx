// Headless route entry for `terminal` in the agent profile.
//
// The agent seed keeps the terminal module but ships no controller UI, so this
// boundary has no UI imports and does not pull modules outside the agent seed
// into the bundle. Full/controller/test builds use `terminal.tsx`.
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "terminal" as const;

export default function TerminalSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-terminal-host="true" />;
}
