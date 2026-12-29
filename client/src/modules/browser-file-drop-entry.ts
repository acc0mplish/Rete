export const loadBrowserFileDrop = import.meta.env.VITE_RETE_BROWSER_FILE_DROP === "1"
  ? () => import("../components/BrowserFileDrop")
  : null;
