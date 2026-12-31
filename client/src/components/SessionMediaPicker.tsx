import { useEffect, useId, useState, type ChangeEvent } from "react";
import { useLang, useT } from "../lib/i18n";

type Kind = "mic" | "camera";
type Permission = "granted" | "prompt" | "denied" | "unknown";
type Status = "loading" | "ready" | "unsupported";

type DeviceChoice = { id: string; label: string };

const COPY = {
  en: {
    mic: {
      label: "Microphone device",
      permission: "Allow microphone access to show device names.",
    },
    camera: {
      label: "Camera device",
      permission: "Allow camera access to show device names.",
    },
    defaultOption: "System default",
    missingOption: "Selected device unavailable",
    loading: "Checking devices…",
    unsupported: "Device selection is not supported by this browser.",
    missing: "The selected device is not connected. Choose another or use the system default.",
    locked: "Locked while on or protected.",
    empty: "No named devices found.",
  },
  ko: {
    mic: {
      label: "마이크 장치",
      permission: "마이크 접근을 허용하면 장치 이름이 표시됩니다.",
    },
    camera: {
      label: "카메라 장치",
      permission: "카메라 접근을 허용하면 장치 이름이 표시됩니다.",
    },
    defaultOption: "시스템 기본 장치",
    missingOption: "선택한 장치를 사용할 수 없음",
    loading: "장치 확인 중…",
    unsupported: "이 브라우저에서는 장치 선택을 지원하지 않습니다.",
    missing: "선택한 장치가 연결되어 있지 않습니다. 다른 장치나 시스템 기본 장치를 선택하세요.",
    locked: "켜져 있거나 보호 중일 때는 변경할 수 없습니다.",
    empty: "이름이 있는 장치가 없습니다.",
  },
} satisfies Record<"en" | "ko", Record<string, unknown>>;

const ALIAS_IDS = new Set(["default", "communications"]);
const ALIAS_LABEL = /^(?:default|communications)\b/i;
const RETE_CAMERA = /(?:^|[^a-z0-9])rete(?:[^a-z0-9]|$)/i;

/** Only named, id-bearing hardware inputs; no aliases and no Rete virtual camera. */
function choicesFrom(devices: MediaDeviceInfo[] | undefined, kind: Kind): DeviceChoice[] {
  const out: DeviceChoice[] = [];
  let list: MediaDeviceInfo[];
  try {
    list = Array.from(devices ?? []);
  } catch {
    return out;
  }
  const expected = kind === "mic" ? "audioinput" : "videoinput";
  const seen = new Set<string>();
  for (const device of list) {
    if (!device || device.kind !== expected) continue;
    const id = typeof device.deviceId === "string" ? device.deviceId.trim() : "";
    const label = typeof device.label === "string" ? device.label.trim() : "";
    if (!id || !label) continue;
    if (ALIAS_IDS.has(id) || ALIAS_LABEL.test(label)) continue;
    if (kind === "camera" && RETE_CAMERA.test(label)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, label });
  }
  return out;
}

/** Read existing permission state only; never prompts and never captures. */
async function existingPermission(kind: Kind): Promise<Permission> {
  try {
    const permissions = typeof navigator !== "undefined" ? navigator.permissions : undefined;
    if (!permissions || typeof permissions.query !== "function") return "unknown";
    const name = kind === "mic" ? "microphone" : "camera";
    const status = await permissions.query({ name } as unknown as PermissionDescriptor);
    const state = status?.state;
    return state === "granted" || state === "prompt" || state === "denied" ? state : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Explicit local device preference for mic or camera capture. Selecting an entry
 * only stores the device id in session memory; the original enable switch still
 * decides when capture starts. Ids are never logged, persisted or transmitted.
 */
export function SessionMediaPicker({ kind, value, onChange, disabled = false }: {
  kind: Kind;
  value: string | null;
  onChange: (value: string | null) => void;
  disabled?: boolean;
}) {
  useT();
  const lang = useLang();
  const copy = COPY[lang === "ko" ? "ko" : "en"];
  const selectId = useId();
  const hintId = useId();
  const [status, setStatus] = useState<Status>("loading");
  const [permission, setPermission] = useState<Permission>("unknown");
  const [options, setOptions] = useState<DeviceChoice[]>([]);

  useEffect(() => {
    const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!media || typeof media.enumerateDevices !== "function") {
      setOptions([]);
      setStatus("unsupported");
      return;
    }
    let alive = true;
    let ticket = 0;
    setStatus("loading");
    const refresh = () => {
      const mine = ++ticket;
      void (async () => {
        const current = await existingPermission(kind);
        if (!alive || mine !== ticket) return;
        let devices: MediaDeviceInfo[];
        try {
          devices = await media.enumerateDevices();
        } catch {
          if (!alive || mine !== ticket) return;
          setOptions([]);
          setPermission(current);
          setStatus("unsupported");
          return;
        }
        if (!alive || mine !== ticket) return;
        setOptions(choicesFrom(devices, kind));
        setPermission(current);
        setStatus("ready");
      })();
    };
    refresh();
    const onDeviceChange = () => refresh();
    media.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      alive = false;
      ticket++;
      media.removeEventListener?.("devicechange", onDeviceChange);
    };
  }, [kind]);

  const selected = value ?? null;
  const known = selected !== null && options.some((option) => option.id === selected);
  const missing = selected !== null && !known && status !== "loading";
  const locked = disabled || status !== "ready";
  const selectValue = selected !== null && (known || missing) ? selected : "";

  let message = "";
  if (status === "loading") message = copy.loading;
  else if (status === "unsupported") message = copy.unsupported;
  else if (missing) message = copy.missing;
  else if (options.length === 0) {
    message = permission === "granted" || permission === "unknown"
      ? copy.empty
      : copy[kind].permission;
  } else if (disabled) message = copy.locked;

  const handleChange = (event: ChangeEvent<HTMLSelectElement>) => {
    if (locked) return;
    const next = event.target.value;
    if (next === "") {
      onChange(null);
      return;
    }
    if (options.some((option) => option.id === next)) onChange(next);
  };

  return (
    <div className="dd-item">
      <label htmlFor={selectId} className="muted small block">{copy[kind].label}</label>
      <select
        id={selectId}
        className="device-select"
        data-testid={`${kind}-device-select`}
        value={selectValue}
        disabled={locked}
        aria-describedby={hintId}
        onChange={handleChange}
        style={{ maxWidth: "100%" }}
      >
        <option value="">{copy.defaultOption}</option>
        {options.map((option) => (
          <option key={option.id} value={option.id}>{option.label}</option>
        ))}
        {missing && selected !== null && (
          <option value={selected} disabled>{copy.missingOption}</option>
        )}
      </select>
      <span id={hintId} className="muted small block" role="status" aria-live="polite">
        {message}
      </span>
    </div>
  );
}
