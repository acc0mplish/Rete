import { useSyncExternalStore } from "react";
import en from "../locales/en.ts";
import { ko } from "../locales/ko.ts";
import { brandDisplayName } from "./branding.ts";
import type { Backend } from "./api.ts";

export type Lang = "en" | "ko";

export type Params = Record<string, string | number | boolean>;
/** Copy: `{name}` placeholders are replaced with params; use a function for plurals. */
export type Msg = string | ((p: Params) => string);
/** All message keys (en.ts is the source of truth). */
export type MsgKey = keyof typeof en;

const LANGUAGE_KEY = "rete.language";

export function langFromTag(tag: string | undefined | null): Lang {
  return tag?.trim().toLowerCase().split("-")[0] === "ko" ? "ko" : "en";
}

function savedLanguage(): Lang | undefined {
  try {
    const saved = globalThis.localStorage?.getItem(LANGUAGE_KEY);
    return saved === "en" || saved === "ko" ? saved : undefined;
  } catch {
    return undefined;
  }
}

function initialLang(): Lang {
  const injected = (globalThis as { __RETE_LANG__?: unknown }).__RETE_LANG__;
  return langFromTag(typeof injected === "string" ? injected : globalThis.navigator?.language);
}

let preference = savedLanguage();
let lang: Lang = preference ?? initialLang();
const listeners = new Set<() => void>();

function applyDocument() {
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang;
  document.title = brandDisplayName(t("app.title"));
}
applyDocument();

export const getLang = () => lang;

/** Apply the driver locale unless the user has explicitly selected one. */
export function setLang(next: Lang) {
  applyLang(preference ?? langFromTag(next));
}

/** Save an explicit Settings choice and synchronize the native desktop shell. */
export async function selectLanguage(next: Lang, backend: Pick<Backend, "kind" | "setLanguage">): Promise<boolean> {
  preference = next;
  applyLang(next);
  let savedLocally = false;
  try {
    const storage = globalThis.localStorage;
    if (storage) {
      storage.setItem(LANGUAGE_KEY, next);
      savedLocally = storage.getItem(LANGUAGE_KEY) === next;
    }
  } catch {
    // A local storage failure must not prevent updating the native shell.
  }
  if (backend.kind !== "desktop") return savedLocally;
  try {
    await backend.setLanguage(next);
  } catch {
    return false;
  }
  return savedLocally;
}

function applyLang(next: Lang) {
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
  const m = (lang === "ko" ? ko[key] : undefined) ?? en[key] ?? key;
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
