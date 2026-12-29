import type { createAppLockController } from "./appLockController";
import type { Lang } from "./i18n";

type OtpPanelRequest = {
  operation: "register" | "display";
  policy: "allow" | "deny" | null;
  lock: ReturnType<typeof createAppLockController> | null;
  lang: Lang;
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
};

export async function requestOtpPanel({
  operation, policy, lock, lang, invoke,
}: OtpPanelRequest): Promise<boolean> {
  if ((operation !== "register" && operation !== "display") ||
      (policy !== "allow" && policy !== "deny") ||
      (operation === "register" && policy !== "allow") ||
      (lang !== "ko" && lang !== "en") || !lock || typeof invoke !== "function") {
    return false;
  }

  try {
    const snapshot = lock.getSnapshot();
    if (snapshot.phase !== "open" || lock.canRender() !== true ||
        lock.getSnapshot() !== snapshot) return false;

    const result = await invoke("app_action", {
      action: { cmd: "openOtpPanel", register: operation === "register", korean: lang === "ko" },
    });
    return (result === null || result === undefined) &&
      lock.getSnapshot() === snapshot && lock.canRender() === true &&
      lock.getSnapshot() === snapshot;
  } catch {
    return false;
  }
}
