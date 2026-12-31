// 用户在界面上明确点选某台设备时，采集层共用的约束与校验。
// 设备 ID 只来自 enumerateDevices()，只在内存里用来比较；不打印、不保存、不发送。
export type MediaKind = "audio" | "video";

const DEVICE_KIND: Record<MediaKind, MediaDeviceKind> = {
  audio: "audioinput",
  video: "videoinput",
};

/** 选中了具体设备就返回精确匹配约束；null / 空 = 原来的默认路线，不加 deviceId。 */
export function exactDeviceConstraint(deviceId: string | null | undefined): { deviceId: { exact: string } } | null {
  return typeof deviceId === "string" && deviceId.length > 0 ? { deviceId: { exact: deviceId } } : null;
}

export function stopStreamTracks(stream: MediaStream | null | undefined): void {
  for (const track of stream?.getTracks() ?? []) {
    try {
      track.stop();
    } catch {
      // 已经停掉的轨道再停一次也没关系
    }
  }
}

function tracksOf(stream: MediaStream, kind: MediaKind): MediaStreamTrack[] {
  return kind === "audio" ? stream.getAudioTracks() : stream.getVideoTracks();
}

function settingsDeviceId(track: MediaStreamTrack | undefined): string | null {
  try {
    const id = track?.getSettings?.().deviceId;
    return typeof id === "string" && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

/**
 * 打开流之后、做任何处理之前调用：返回应当使用的轨道。
 * - 未选具体设备（null / undefined）：保持原来的路线，取第一条同类轨道，不做额外判断。
 * - 选了具体设备：轨道必须存在且 settings.deviceId 完全一致；缺失或不一致时停掉流里的每一条轨道并返回 null（不回退到默认设备）。
 */
export function verifySelectedTrack(
  stream: MediaStream,
  kind: MediaKind,
  deviceId: string | null | undefined,
): MediaStreamTrack | null {
  const tracks = tracksOf(stream, kind);
  if (!exactDeviceConstraint(deviceId)) return tracks[0] ?? null;
  const wanted = deviceId as string;
  if (tracks.length === 0 || !tracks.every((track) => settingsDeviceId(track) === wanted)) {
    stopStreamTracks(stream);
    return null;
  }
  return tracks[0] ?? null;
}

/**
 * 选中的设备在使用中被移除时回调（只通过 devicechange 后的 enumerateDevices 判断）。
 * 返回清理函数：调用后移除监听，不会再回调。
 */
export function watchDeviceRemoval(
  kind: MediaKind,
  deviceId: string,
  onRemoved: () => void,
): () => void {
  const devices = navigator.mediaDevices as (MediaDevices & {
    addEventListener?: (type: string, listener: () => void) => void;
    removeEventListener?: (type: string, listener: () => void) => void;
  }) | undefined;
  if (!devices || typeof devices.enumerateDevices !== "function"
    || typeof devices.addEventListener !== "function" || typeof devices.removeEventListener !== "function") {
    return () => {};
  }
  let active = true;
  let removed = false;
  let seq = 0;
  const listener = () => {
    if (!active || removed) return;
    const mine = ++seq;
    void devices.enumerateDevices().then((list) => {
      if (!active || removed || mine !== seq) return;
      const stillThere = Array.isArray(list)
        && list.some((device) => device.kind === DEVICE_KIND[kind] && device.deviceId === deviceId);
      if (stillThere) return;
      removed = true;
      onRemoved();
    }).catch(() => {});
  };
  devices.addEventListener("devicechange", listener);
  return () => {
    if (!active) return;
    active = false;
    devices.removeEventListener?.("devicechange", listener);
  };
}
