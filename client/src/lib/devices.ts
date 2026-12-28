// "我的设备"的列表操作（纯函数）。保存在 config.toml 的 [[device]] 里（见 Rust 端 devices.rs），
// Modifier key mode stays in memory only.
import type { ModifierMode, MouseMode, Platform, QualitySettings, ResumeToken, SavedDevice } from "./api";
import { matchesDeviceSearch } from "./device-search.ts";

/** 最多保存多少台（与 Rust 端 devices::MAX 相同） */
export const MAX_DEVICES = 50;

export type DeviceId = Pick<SavedDevice, "server" | "code">;
export const sameDevice = (a: DeviceId, b: DeviceId) => a.server === b.server && a.code === b.code;

const compatibleHost = (a?: string | null, b?: string | null) => !a || !b || a === b;

function modifierPreference(mode: unknown): Pick<SavedDevice, "modifierMode"> {
  return mode === "strict" || mode === "swap" || mode === "hybrid" ? { modifierMode: mode } : {};
}

export function storageDevices(list: SavedDevice[]) {
  return list.map((device: SavedDevice & { modifier_mode?: unknown }) => {
    const { modifierMode: _mode, modifier_mode: _nativeMode, ...stored } = device;
    return stored;
  });
}

export function mergeLoadedDevices(current: SavedDevice[], loaded: SavedDevice[]): SavedDevice[] {
  const incoming = storageDevices(loaded).filter((device) => !current.some((entry) => sameDevice(device, entry)));
  return sortDevices([...current, ...incoming]);
}

/** 控制码显示成 "123 456" */
export const fmtCode = (code: string) => (code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

/** 显示的名字：自己起的名字 > 对方的设备名 > 控制码 */
export const deviceTitle = (d: SavedDevice) => d.alias?.trim() || d.name.trim() || fmtCode(d.code);

/** 历史记录只有系统名称，Linux 上可能是发行版的 PRETTY_NAME（例如 Ubuntu 24.04 LTS）。 */
export function devicePlatform(os: string): Platform | "unknown" {
  if (/android/i.test(os)) return "android";
  if (/\b(ios|ipados|iphone|ipad)\b/i.test(os)) return "ios";
  if (/\b(mac|macos|macintosh|os x|darwin|apple)\b/i.test(os)) return "mac";
  if (/\bwin(dows|32|64|\d+|\b)/i.test(os)) return "windows";
  if (/linux|ubuntu|debian|fedora|centos|red hat|suse|manjaro|nixos|pop!_os|deepin|kylin|统信|麒麟|\b(arch|mint|uos|rhel)\b/i.test(os)) return "linux";
  return "unknown";
}

/** 最近连过的在前面 */
export const sortDevices = (list: SavedDevice[]) => [...list].sort((a, b) => b.lastUsed - a.lastUsed);

/** 连上了：记下（或更新）这台电脑。自己起的名字保留，对方的名字、系统、凭证、画质、鼠标模式用这次的 */
export function remember(
  list: SavedDevice[],
  seen: DeviceId & {
    name: string;
    os: string;
    resume: ResumeToken | null;
    quality: QualitySettings | null;
    hostKey?: string | null;
    mouse?: MouseMode | null;
    swapCtrlCommand?: boolean;
  },
  now: number,
): SavedDevice[] {
  const old = list.find((d) => sameDevice(d, seen));
  const d: SavedDevice = {
    server: seen.server,
    code: seen.code,
    alias: old?.alias ?? null,
    name: seen.name.trim() || old?.name || "",
    os: seen.os.trim() || old?.os || "",
    resume: seen.resume ?? old?.resume ?? null,
    lastUsed: now,
    quality: seen.quality ?? old?.quality ?? null,
    mouse: seen.mouse ?? old?.mouse ?? null,
    swapCtrlCommand: seen.swapCtrlCommand ?? old?.swapCtrlCommand ?? false,
    ...modifierPreference(compatibleHost(old?.hostKey, seen.hostKey) ? old?.modifierMode : undefined),
    // 只在用户更改时更新，连接和重连（包括终端、扩展屏）不覆盖。
    autoPrivacy: old?.autoPrivacy ?? false,
    autoHostMute: old?.autoHostMute ?? false,
    viewStyle: old?.viewStyle ?? null,
    virtualDisplay: old?.virtualDisplay ?? null,
    virtualLayout: old?.virtualLayout,
    // 对方的公钥：连上时确认过的（第一次连上、或者用户信任了新的身份）代替旧的
    hostKey: seen.hostKey ?? old?.hostKey ?? null,
  };
  return restoreDevice(list, d);
}

/** 更新设备名或会话偏好（列表里没有就什么也不变） */
export function patchDevice(
  list: SavedDevice[],
  id: DeviceId,
  patch: Partial<Pick<SavedDevice,
    "alias" | "quality" | "mouse" | "swapCtrlCommand" | "modifierMode" | "autoPrivacy" | "autoHostMute" | "viewStyle" | "virtualDisplay" | "virtualLayout"
  >>,
) {
  if (!list.some((d) => sameDevice(d, id))) return list;
  return list.map((d) => (sameDevice(d, id) ? { ...d, ...patch } : d));
}

type InputSettings = DeviceId & {
  hostKey?: string | null;
  mouseMode: MouseMode;
  swapCtrlCommand: boolean;
  modifierMode?: ModifierMode;
};

// Track selections per session. The mouse and legacy toggle in the device list may come from another session.
export function inputSettingsHandler(
  initial: InputSettings,
  modifierEnabled: boolean,
  current: () => SavedDevice[],
  updateMemory: (list: SavedDevice[]) => void,
  persist: (list: SavedDevice[]) => void,
) {
  let previousMode = initial.modifierMode;
  return (session: InputSettings, intent?: "reset-modifier") => {
    if (intent === "reset-modifier") {
      const { modifierMode: resetMode } = modifierPreference(previousMode);
      if (modifierEnabled && session.modifierMode === undefined && resetMode !== undefined) {
        previousMode = undefined;
        const list = current();
        const saved = list.find((device) => sameDevice(device, session));
        if (saved && session.hostKey && saved.hostKey === session.hostKey && saved.modifierMode === resetMode) {
          const { modifierMode: _mode, ...device } = saved;
          updateMemory(list.map((entry) => entry === saved ? device : entry));
        }
      }
      return;
    }

    const list = current();
    if (modifierEnabled && session.modifierMode !== previousMode) {
      previousMode = session.modifierMode;
      const saved = list.find((device) => sameDevice(device, session));
      const patch = modifierPreference(previousMode);
      if (saved && patch.modifierMode && compatibleHost(saved.hostKey, session.hostKey)) {
        updateMemory(patchDevice(list, session, patch));
      }
      return;
    }
    persist(patchDevice(list, session, {
      mouse: session.mouseMode,
      swapCtrlCommand: session.swapCtrlCommand,
    }));
  };
}

/** 重命名：和对方的设备名一样、或者清空，就是不另起名字 */
export function renameDevice(list: SavedDevice[], id: DeviceId, name: string) {
  const d = list.find((x) => sameDevice(x, id));
  if (!d) return list;
  const n = name.trim();
  return patchDevice(list, id, { alias: n && n !== d.name ? n : null });
}

export const forgetDevice = (list: SavedDevice[], id: DeviceId) => list.filter((d) => !sameDevice(d, id));

/** 撤销移除：放回原来的位置（按最后连接时间） */
export const restoreDevice = (list: SavedDevice[], d: SavedDevice) =>
  sortDevices([d, ...forgetDevice(list, d)]).slice(0, MAX_DEVICES);

/** 搜索：名字（不分大小写）或控制码（可以带空格） */
export function matchDevice(d: SavedDevice, query: string): boolean {
  return matchesDeviceSearch(deviceTitle(d), d.name, d.code, query);
}

/** "刚刚" / "5 分钟前" / "3 天前" / 很久以前的写日期 */
export function relativeTime(ms: number, now: number, locale: string): string {
  if (!ms) return "";
  const s = Math.max(0, (now - ms) / 1000);
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  if (s < 60) return rtf.format(0, "second");
  if (s < 3600) return rtf.format(-Math.floor(s / 60), "minute");
  if (s < 86400) return rtf.format(-Math.floor(s / 3600), "hour");
  if (s < 86400 * 30) return rtf.format(-Math.floor(s / 86400), "day");
  return new Date(ms).toLocaleDateString(locale);
}
