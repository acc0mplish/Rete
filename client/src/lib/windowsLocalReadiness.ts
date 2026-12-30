const statuses = {
  install: ["system", "user", "unknown"],
  service: ["running", "stopped", "not-applicable", "unknown"],
  tray: ["running", "unknown"],
  console: ["current", "different", "unknown"],
  agent: ["connected", "disconnected", "not-applicable", "unknown"],
} as const;

export type WindowsLocalReadiness = {
  [Key in keyof typeof statuses]: (typeof statuses)[Key][number];
};

export function parseWindowsLocalReadiness(value: unknown): WindowsLocalReadiness | null {
  try {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;

    const keys = Object.keys(statuses) as (keyof WindowsLocalReadiness)[];
    if (Reflect.ownKeys(value).length !== keys.length) return null;
    const entries: [keyof WindowsLocalReadiness, string][] = [];
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) return null;
      const status: unknown = descriptor.value;
      const allowed: readonly string[] = statuses[key];
      if (typeof status !== "string" || !allowed.includes(status)) return null;
      entries.push([key, status]);
    }
    const result = Object.fromEntries(entries) as WindowsLocalReadiness;
    const { install, service, tray, console, agent } = result;
    if (install === "user") {
      return service === "not-applicable" && agent === "not-applicable" ? result : null;
    }
    if (install === "unknown") {
      return service === "unknown" && agent === "unknown" ? result : null;
    }
    if (service === "not-applicable" || agent === "not-applicable") return null;
    if (agent === "connected" && (service !== "running" || tray !== "running" || console !== "current")) {
      return null;
    }
    if (agent === "disconnected") {
      return tray === "running" &&
        (service === "running" || service === "stopped") &&
        (console === "current" || console === "different") ? result : null;
    }
    return result;
  } catch {
    return null;
  }
}

/**
 * Manual, argument-free local check. Native code owns authorization and evidence.
 * Null covers unsupported, malformed, and failed replies without exposing payloads.
 * The caller owns freshness from request start (45 seconds) and may ignore late
 * settlements, including after focus invalidation or a newer request.
 */
export async function checkWindowsLocalReadiness(
  invoke: (command: "host_state", args: { windowsReadiness: true }) => Promise<unknown>,
): Promise<WindowsLocalReadiness | null> {
  try {
    return parseWindowsLocalReadiness(await invoke("host_state", { windowsReadiness: true }));
  } catch {
    return null;
  }
}
