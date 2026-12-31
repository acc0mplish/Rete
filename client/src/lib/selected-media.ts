// Shared constraints and validation in the capture layer when the user explicitly selects a device in the UI.
// Device IDs come only from enumerateDevices() and are used only for in-memory comparison; never printed, saved, or sent.
export type MediaKind = "audio" | "video";

const DEVICE_KIND: Record<MediaKind, MediaDeviceKind> = {
  audio: "audioinput",
  video: "videoinput",
};

/** If a specific device is selected, return exact match constraint; null / empty = original default path, no deviceId added. */
export function exactDeviceConstraint(deviceId: string | null | undefined): { deviceId: { exact: string } } | null {
  return typeof deviceId === "string" && deviceId.length > 0 ? { deviceId: { exact: deviceId } } : null;
}

export function stopStreamTracks(stream: MediaStream | null | undefined): void {
  for (const track of stream?.getTracks() ?? []) {
    try {
      track.stop();
    } catch {
      // Stopping an already stopped track again is harmless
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
 * Call after opening the stream and before any processing: returns the track to use.
 * - No specific device selected (null / undefined): keep the original path, take the first track of the same kind, with no extra checks.
 * - Specific device selected: track must exist and settings.deviceId must match exactly; if missing or mismatched, stop every track in stream and return null (no fallback to default device).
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
 * Callback when the selected device is removed while in use (determined only via enumerateDevices after devicechange).
 * Returns a cleanup function: calling it removes the listener so it never calls back again.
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
