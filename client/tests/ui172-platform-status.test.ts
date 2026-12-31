import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createTestServer } from "./vite-test-cache.ts";
import type * as PlatformStatus from "../src/components/TailscalePlatformStatus";

const src = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), "utf8");

test("platform status renders idle status with a real check button in KO and EN without auto-querying", async (test) => {
  const source = "/src/components/TailscalePlatformStatus.tsx";
  const vite = await createTestServer({
    root: fileURLToPath(new URL("../", import.meta.url)),
    configFile: false,
    envFile: false,
    appType: "custom",
    server: { middlewareMode: true, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    plugins: [react()],
  });
  test.after(() => vite.close());
  const mod = await vite.ssrLoadModule(source) as typeof PlatformStatus;

  let lookups = 0;
  let refreshed = 0;
  const lookup = async () => {
    lookups += 1;
    return { status: "ok" as const, peers: [] };
  };
  const onRefreshed = () => { refreshed += 1; };

  const ko = renderToStaticMarkup(createElement(mod.TailscalePlatformStatus, { lang: "ko", lookup, onRefreshed }));
  const en = renderToStaticMarkup(createElement(mod.TailscalePlatformStatus, { lang: "en", lookup, onRefreshed }));

  // SSR never runs effects, so mounting must not trigger a status lookup or refresh callback.
  assert.equal(lookups, 0);
  assert.equal(refreshed, 0);

  assert.match(ko, /data-testid="tailscale-platform-status" data-status="idle"/);
  assert.match(ko, /<div class="row-desc" role="status" aria-live="polite" data-testid="tailscale-platform-result">아직 상태를 확인하지 않았습니다\.<\/div>/);
  assert.match(ko, /<button type="button" class="ghost-btn small" data-testid="tailscale-platform-refresh" aria-busy="false">상태 확인<\/button>/);
  assert.match(ko, /Tailscale 상태/);
  assert.match(ko, /로그인하거나 계정을 변경하려면 이 컴퓨터의 Tailscale 앱이나 트레이 메뉴를 사용한 뒤 다시 조회하세요\./);

  assert.match(en, /data-testid="tailscale-platform-status" data-status="idle"/);
  assert.match(en, /<div class="row-desc" role="status" aria-live="polite" data-testid="tailscale-platform-result">Status has not been checked yet\.<\/div>/);
  assert.match(en, /<button type="button" class="ghost-btn small" data-testid="tailscale-platform-refresh" aria-busy="false">Check status<\/button>/);
  assert.match(en, /Tailscale status/);
  assert.match(en, /To sign in or change accounts, use the Tailscale app or tray menu on this computer, then refresh\./);

  for (const html of [ko, en]) {
    // Exactly one real, enabled button; sign-in/account changes stay in the app/tray hint.
    assert.equal((html.match(/<button\b/g) ?? []).length, 1);
    assert.doesNotMatch(html, /disabled|<form|type="submit"|<a\b/);
    assert.doesNotMatch(html, /<button[^>]*>(?:(?!<\/button>).)*(?:Sign in|Log in|account|로그인|계정)/i);
  }
});

test("Tailscale page limits platform status to desktop Windows/Linux and keeps Mac account controls", () => {
  const settings = src("components/SettingsView.tsx");
  const page = settings.slice(settings.indexOf("function TailscalePage()"));
  assert.ok(page.length > 0, "TailscalePage must exist");

  // Platform status only runs in packaged desktop builds on Windows/Linux with a lookup available.
  assert.match(
    page,
    /import\.meta\.env\.RETE_DESKTOP && api\.kind === "desktop" && \(\/Win\/\.test\(platform\) \|\| \/Linux\/\.test\(platform\)\) && tailscalePeers && settings && \([\s\S]{0,220}<TailscalePlatformStatus\b/,
  );
  // Mac keeps the existing account management wired.
  assert.match(
    page,
    /import\.meta\.env\.RETE_DESKTOP && api\.kind === "desktop" && \/Mac\/\.test\(navigator\.platform\) && <TailscaleAccounts\b/,
  );
  // No account action was added to the platform status component itself.
  const status = src("components/TailscalePlatformStatus.tsx");
  assert.doesNotMatch(status, /TailscaleAccounts|onChanged|signIn|signOut|logout|login/i);
});
