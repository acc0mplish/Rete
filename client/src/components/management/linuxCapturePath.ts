type LinuxCapturePath = "x11" | "wlr" | "portal";
type LinuxCapability = "available" | "blocked" | "approval-required" | "unknown";

export interface LinuxPreflight {
  readonly session: "x11" | "wayland" | "headless" | "unknown";
  readonly capture: LinuxCapability;
  readonly input: LinuxCapability;
  readonly capturePath?: LinuxCapturePath;
}

const labels = {
  x11: "X11",
  portal: "Wayland 포털",
  wlr: "Wayland wlroots",
};

export function linuxCaptureLabel(path: LinuxCapturePath | undefined): string {
  return path === undefined ? "미확인" : labels[path];
}

export function validLinuxCapturePath(
  path: unknown, { session, capture, input }: LinuxPreflight,
): path is LinuxCapturePath {
  if ((capture === "approval-required" || input === "approval-required") && path !== "portal") return false;
  return (session === "x11" && path === "x11") ||
    (session === "wayland" && (path === "portal" || path === "wlr"));
}
