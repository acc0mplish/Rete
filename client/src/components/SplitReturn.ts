import { createContext } from "react";
import type { Session } from "../lib/store";

export type SplitSnapshot = { terminal: boolean; layout: 1 | 2 | 4; slots: (string | null)[] };
export type SplitBridge = { resume: SplitSnapshot | null; active: Session | null; alive: boolean };
export const SplitReturn = createContext<SplitBridge | null>(null);
