// UI language: English.
//
// The console renders English copy from src/locales/en.ts. Module-boundary
// strings keep their en/ko lookup in module-i18n.ts; the desktop shell injects
// window.__RETE_LANG__ ("en") and keeps the "lang-changed" contract for future
// locales.
import { useSyncExternalStore } from "react";
import en from "../locales/en.ts";
import { brandDisplayName } from "./branding.ts";

export type Lang = "en";

export type Params = Record<string, string | number | boolean>;
/** Copy: `{name}` placeholders are replaced with params; use a function for plurals. */
export type Msg = string | ((p: Params) => string);
/** All message keys (en.ts is the source of truth). */
export type MsgKey = keyof typeof en;

const DICT: Record<Lang, Record<MsgKey, Msg>> = { en };

/** Language-tag detection kept for the driver contract; only English remains. */
export function langFromTag(_tag: string | undefined | null): Lang {
  return "en";
}

function initialLang(): Lang {
  const injected = (globalThis as { __RETE_LANG__?: unknown }).__RETE_LANG__;
  return langFromTag(typeof injected === "string" ? injected : globalThis.navigator?.language);
}

let lang: Lang = initialLang();
const listeners = new Set<() => void>();

function applyDocument() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang;
  document.title = brandDisplayName(t("app.title"));
}
applyDocument();

export const getLang = () => lang;

/** Switch only the UI locale (call api.setLanguage to tell the Rust side). */
export function setLang(next: Lang) {
  if (next === lang) return;
  lang = next;
  applyDocument();
  for (const l of listeners) l();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function t(key: MsgKey, params?: Params): string {
  // Missing copy (for example a new Rust problem kind without a frontend key) shows the key.
  const m = DICT[lang][key] ?? key;
  if (typeof m === "function") return m(params ?? {});
  if (!params) return m;
  return m.replace(/\{(\w+)\}/g, (all, k: string) => (k in params ? String(params[k]) : all));
}

/** In components: re-render when the locale changes. */
export function useT(): typeof t {
  useSyncExternalStore(subscribe, getLang);
  return t;
}

export function useLang(): Lang {
  return useSyncExternalStore(subscribe, getLang);
}
