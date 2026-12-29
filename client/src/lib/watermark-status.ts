import {
  watermarkStatusText,
  type WatermarkLanguage,
  type WatermarkStatusCode,
} from "./session-watermark.ts";

export type { WatermarkLanguage, WatermarkStatusCode };

const copy = {
  en: {
    title: "Synthetic watermark preview",
    withheld: "Screen, recording, and recognition samples were withheld.",
  },
  ko: {
    title: "합성 워터마크 미리보기",
    withheld: "화면, 녹화, 인식 표본을 제공하지 않았습니다.",
  },
} as const;

export function describeWatermarkStatus(code: WatermarkStatusCode, language: WatermarkLanguage) {
  const { message, refusal } = watermarkStatusText(code, language);
  const { title, withheld } = copy[language];
  return {
    title,
    message,
    refusal,
    blocked: refusal !== undefined,
    withheld: refusal !== undefined || code === "inactive" ? withheld : undefined,
  };
}
