export const loadSessionPrint = import.meta.env.VITE_RETE_LOCAL_PRINT === "1"
  ? () => import("./entries/printer-redirection")
  : null;
