export type LocalStylusEntry = typeof import("./entries/stylus.ts");

export async function loadLocalStylus(): Promise<LocalStylusEntry | null> {
  if (import.meta.env.VITE_RETE_STYLUS_SYNTHETIC === "1") {
    return import("./entries/stylus.ts");
  }
  return null;
}
