import { createContext } from "react";
import type { InventoryError } from "./contracts.ts";

export const EnrollmentIssueSession = createContext<{
  readonly revision: string | undefined;
  readonly onAccessError: (error: InventoryError) => void;
} | null>(null);
