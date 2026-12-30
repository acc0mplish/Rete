import { createContext, useContext } from "react";

export const WorkspaceLanguage = createContext<"ko" | "en" | null>(null);

export const useWorkspaceLanguage = () => useContext(WorkspaceLanguage);
