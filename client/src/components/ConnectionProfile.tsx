import type { Codec, SavedDevice } from "../lib/api";
import { bestCodec } from "../lib/codec";
import { resolveQuality } from "../lib/connection-profile";
import type { Lang } from "../lib/i18n";
import { CODEC_LABEL, presetSettings, type PresetId } from "../lib/presets";
import { moduleUiRegistration } from "../modules/ui-registry";

export function profilesRegistered(
  platform: "web" | "desktop", profile: string, excluded: readonly string[],
): boolean {
  if (profile !== "full" && profile !== "controller") return false;
  const owners = ["core.controller", platform === "web" ? "console.web" : "core.ui-shell"] as const;
  return owners.every((id) => !excluded.includes(id) && moduleUiRegistration(id)?.manifest.defaultEnabled === true);
}

export function desktopConnectionProfile(
  devices: readonly SavedDevice[],
  server: string,
  code: string,
  preset: PresetId,
  decoders: Codec[],
  useSaved: boolean,
) {
  const codec = bestCodec(decoders);
  if (!codec) return null;
  const saved = devices.find((device) => device.server === server && device.code === code)?.quality;
  return resolveQuality({
    fallback: presetSettings(preset, codec),
    decoders,
    saved,
    useSaved,
  });
}

export type ProfileResolution = ReturnType<typeof desktopConnectionProfile>;

const copy = {
  en: {
    device: "Saved device quality",
    global: "Global preset",
    policy: "Policy quality",
    native: "Native resolution",
    adaptiveOn: "Adaptive on",
    adaptiveOff: "Adaptive off",
    stale: "Saved quality is unavailable on this client. Using the global preset.",
    blocked: "No compatible connection quality. Check decoder availability.",
    useGlobal: "Use global preset",
    useSaved: "Return to saved quality",
    replace: "Connecting successfully with a preset may replace saved quality. You can switch back before connecting.",
  },
  ko: {
    device: "기기 저장 품질",
    global: "전역 프리셋",
    policy: "정책 품질",
    native: "원본 해상도",
    adaptiveOn: "적응형 켜짐",
    adaptiveOff: "적응형 꺼짐",
    stale: "이 클라이언트에서 저장 품질을 사용할 수 없어 전역 프리셋을 적용합니다.",
    blocked: "호환되는 연결 품질이 없습니다. 디코더 지원 여부를 확인하세요.",
    useGlobal: "전역 프리셋 사용",
    useSaved: "저장 품질로 복귀",
    replace: "프리셋으로 연결에 성공하면 저장 품질이 바뀔 수 있습니다. 연결 전에 저장 품질로 돌아갈 수 있습니다.",
  },
};

export function ConnectionProfile({ profile, lang, disabled, canRestore, onUseSaved }: {
  profile: ProfileResolution;
  lang: Lang;
  disabled?: boolean;
  canRestore?: boolean;
  onUseSaved?: (useSaved: boolean) => void;
}) {
  const messages = copy[lang];
  if (!profile) return <p className="field-error" role="alert">{messages.blocked}</p>;

  const { source, quality, stale } = profile;
  const resolution = quality.maxShort ? `${quality.maxShort}p` : messages.native;
  const showToggle = source === "device" || (source === "global" && canRestore);
  return (
    <>
      <p className="field-hint" role="status">
        <strong>{messages[source]}</strong>
        {" · "}{quality.fps} fps · {resolution} · {quality.bitrateKbps} kbps · {CODEC_LABEL[quality.codec]}
        {" · "}{quality.adaptive ? messages.adaptiveOn : messages.adaptiveOff}
        {stale && <span>{messages.stale}</span>}
      </p>
      {onUseSaved && showToggle && (
        <button type="button" className="text-btn" disabled={disabled} onClick={() => onUseSaved(source !== "device")}>
          {source === "device" ? messages.useGlobal : messages.useSaved}
        </button>
      )}
      {onUseSaved && showToggle && source === "global" && <p className="field-hint">{messages.replace}</p>}
    </>
  );
}
