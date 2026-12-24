// Lazy route entry for `terminal`. Everything that pulls in xterm lives here
// and is reachable only through the generated active route table.
import LocalTerminalsImpl from "../../components/LocalTerminals";
import { TerminalView as TerminalViewImpl } from "../../components/TerminalView";
import "../../components/terminal.css";
import { TerminalSession } from "../../lib/terminal.ts";
import type { ModuleSurfaceProps } from "../entry-types.ts";

export const moduleId = "terminal" as const;
export { TerminalSession as Session };
export const LocalView = LocalTerminalsImpl;
export const View = TerminalViewImpl;

export default function TerminalSurface(_props: ModuleSurfaceProps) {
  return <div className="module-surface" data-module-id={moduleId} data-terminal-host="true" />;
}
