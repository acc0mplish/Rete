// 界面的外观：跟随系统 / 浅色 / 深色（烟晶默认）。
//
// 颜色都是 styles.css 里的变量，<html data-theme="light|dark"> 决定用哪一套：跟随系统时是系统现在的（系统换了马上跟着换）。
// <meta name="color-scheme"> 让滚动条、输入框这些浏览器自己画的部分也跟着变（styles.css 把它映射到 color-scheme）。
// 整个界面都是脚本画的，没有脚本时什么也不显示，所以由脚本决定用哪一套颜色不会有"脚本没加载时颜色不对"的问题。
//
// 选的外观：桌面版记在 config.toml（Rust 端，打开窗口时注入 window.__RETE_THEME__，见 api.setTheme），
// 网页版记在浏览器的 localStorage。
import { useSyncExternalStore } from "react";
import {
  applyBrandThemePalette,
  branding,
  resolveBrandThemePalette,
  type BrandTheme,
} from "./branding.ts";
import {
  applyEntitlementThemeFallback,
  entitlementView,
  type EntitlementView,
} from "./entitlement.ts";

export type ThemePref = "system" | "light" | "dark";
export type Theme = "light" | "dark";
export const THEMES: ThemePref[] = ["system", "light", "dark"];

/** 网页版记在 localStorage 里的键 */
export const THEME_KEY = "rete.theme";

const media = globalThis.matchMedia?.("(prefers-color-scheme: dark)");

const isPref = (v: unknown): v is ThemePref => v === "system" || v === "light" || v === "dark";

function initial(): ThemePref {
  const injected = (globalThis as { __RETE_THEME__?: unknown }).__RETE_THEME__;
  if (isPref(injected)) return injected;
  try {
    const saved = globalThis.localStorage?.getItem(THEME_KEY);
    if (isPref(saved)) return saved;
  } catch {
    // 浏览器不让用存储：使用默认外观
  }
  return "dark";
}

let pref: ThemePref = initial();
/** Latest ui.branding entitlement view; absent/default until appInfo loads. */
let entitlementFallback: EntitlementView | null = null;
/** Optional branded palette delivered by the shipping entitlement config. */
let appBrandTheme: BrandTheme | null = null;
const listeners = new Set<() => void>();

/** 系统现在是不是深色 */
export const systemTheme = (): Theme => (media?.matches ? "dark" : "light");

/** 现在实际用的 */
export const resolvedTheme = (): Theme => (pref === "system" ? systemTheme() : pref);

export const getThemePref = () => pref;

function apply() {
  if (typeof document === "undefined") return;
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  const entitlement = entitlementFallback ?? entitlementView(null);
  const palette = resolveBrandThemePalette({
    injected: branding(),
    appBrandTheme,
    entitlementState: entitlement.state,
  });
  applyBrandThemePalette(document.documentElement, palette?.theme ?? null, theme);
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", pref === "system" ? "light dark" : pref);
  applyEntitlementThemeFallback(entitlement);
}

/**
 * Applies ui.branding theme selection (branding or default fallback) and the
 * optional shipping-config palette without touching light/dark preference.
 */
export function setEntitlementFallback(next: EntitlementView | null, brandTheme: BrandTheme | null = null) {
  entitlementFallback = next;
  appBrandTheme = brandTheme;
  if (typeof document !== "undefined") {
    apply();
  }
}

function notify() {
  for (const l of listeners) l();
}

apply();
media?.addEventListener("change", () => {
  apply();
  notify();
});

/** 只切换界面（记下来请用 api.setTheme） */
export function setThemePref(next: ThemePref) {
  if (next === pref) return;
  pref = next;
  apply();
  notify();
}

function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/** 选的外观（跟随系统 / 浅色 / 深色） */
export function useThemePref(): ThemePref {
  return useSyncExternalStore(subscribe, getThemePref);
}

/** 现在实际用的（跟随系统时是系统现在的） */
export function useResolvedTheme(): Theme {
  return useSyncExternalStore(subscribe, resolvedTheme);
}
