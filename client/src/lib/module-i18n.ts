// Lookup for M0-25 module-boundary strings (en source plus ko only).
import { moduleStrings, type ModuleMsgKey } from "../locales/en.ts";
import { koModuleStrings } from "../locales/ko.ts";

export type ModuleLang = "en" | "ko";
export type { ModuleMsgKey };

export function moduleText(key: ModuleMsgKey, lang: ModuleLang = "en"): string {
  return lang === "ko" ? koModuleStrings[key] : moduleStrings[key];
}

export function moduleMsgKeys(): readonly ModuleMsgKey[] {
  return Object.keys(moduleStrings) as ModuleMsgKey[];
}
