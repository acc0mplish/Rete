export type HistoryDeviceIdentity = {
  server: string;
  code: string;
  hostKey: string | null;
};

export type HistoryDeviceBinding = { salt: string; digest: string };

const saltPattern = /^[0-9a-f]{32}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export function readHistoryDeviceBinding(value: unknown): HistoryDeviceBinding | undefined {
  if (!value || typeof value !== "object") return;
  const { salt, digest } = value as Partial<HistoryDeviceBinding>;
  if (typeof salt === "string" && saltPattern.test(salt) &&
      typeof digest === "string" && digestPattern.test(digest)) return { salt, digest };
}

export function uniqueHistoryDevice<T extends HistoryDeviceIdentity>(
  devices: readonly T[], server: string, code: string,
): T | undefined {
  const matches = devices.filter((device) => device.server === server && device.code === code);
  if (matches.length === 1 && matches[0].hostKey && /^[0-9a-fA-F]{64}$/.test(matches[0].hostKey)) return matches[0];
}

async function digestDevice(device: HistoryDeviceIdentity, salt: string): Promise<string> {
  const input = new TextEncoder().encode(JSON.stringify([
    "rete.local-history.device.v1", salt, device.server, device.code, device.hostKey,
  ]));
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", input)));
}

export async function bindHistoryDevice(
  session: HistoryDeviceIdentity, devices: readonly HistoryDeviceIdentity[],
): Promise<HistoryDeviceBinding | undefined> {
  const device = uniqueHistoryDevice(devices, session.server, session.code);
  if (!device || device.hostKey !== session.hostKey) return;
  try {
    const salt = hex(crypto.getRandomValues(new Uint8Array(16)));
    return { salt, digest: await digestDevice(session, salt) };
  } catch {
    return undefined;
  }
}

export function captureHistoryDevice(
  session: HistoryDeviceIdentity & { state: string; mode: string; viewOnlyLocked: boolean | null },
  saved: () => readonly HistoryDeviceIdentity[] | undefined,
) {
  const { server, code, hostKey } = session;
  const desktop = () => session.mode === "desktop" && !session.viewOnlyLocked;
  if (session.state !== "live" || !desktop() || !hostKey || !saved()) return () => undefined;
  // The first authenticated hello can reach the observer before rememberSession.
  return () => {
    if (!desktop() || session.server !== server || session.code !== code || session.hostKey !== hostKey) return;
    const devices = saved();
    if (devices) return bindHistoryDevice({ server, code, hostKey }, devices);
  };
}

export async function resolveHistoryDevices<T extends HistoryDeviceIdentity>(
  bindings: readonly (HistoryDeviceBinding | undefined)[], devices: readonly T[], server: string,
): Promise<(T | undefined)[]> {
  const candidates = devices.filter((device) =>
    device.server === server && uniqueHistoryDevice(devices, server, device.code) === device);
  try {
    return await Promise.all(bindings.map(async (binding) => {
      if (!binding) return undefined;
      const matches = await Promise.all(candidates.map(async (device) =>
        await digestDevice(device, binding.salt) === binding.digest ? device : undefined));
      const exact = matches.filter((device) => device !== undefined);
      return exact.length === 1 ? exact[0] : undefined;
    }));
  } catch {
    return bindings.map(() => undefined);
  }
}
