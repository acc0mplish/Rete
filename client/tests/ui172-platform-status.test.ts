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
  assert.match(ko, /data-testid="tailscale-platform-scope">Windows와 Linux에서 Rete는 Tailscale 상태만 표시합니다\. Rete에서 계정을 추가하거나 전환하는 기능은 macOS에서만 사용할 수 있습니다\. 여기서는 이 컴퓨터의 Tailscale 앱이나 클라이언트에서 로그인하거나 계정을 변경한 뒤 다시 조회하세요\.<\/div>/);

  assert.match(en, /data-testid="tailscale-platform-status" data-status="idle"/);
  assert.match(en, /<div class="row-desc" role="status" aria-live="polite" data-testid="tailscale-platform-result">Status has not been checked yet\.<\/div>/);
  assert.match(en, /<button type="button" class="ghost-btn small" data-testid="tailscale-platform-refresh" aria-busy="false">Check status<\/button>/);
  assert.match(en, /Tailscale status/);
  assert.match(en, /data-testid="tailscale-platform-scope">On Windows and Linux, Rete shows Tailscale status only; adding or switching accounts in Rete is available on macOS\. To sign in or change accounts here, use the Tailscale app or client on this computer, then refresh\.<\/div>/);

  for (const html of [ko, en]) {
    // Exactly one real, enabled button; sign-in/account changes stay in the app/client scope hint.
    assert.equal((html.match(/<button\b/g) ?? []).length, 1);
    assert.doesNotMatch(html, /disabled|<form|type="submit"|<a\b/);
    assert.doesNotMatch(html, /<button[^>]*>(?:(?!<\/button>).)*(?:Sign in|Log in|account|로그인|계정)/i);
    assert.doesNotMatch(html, /tray|트레이/i);
  }
});

test("Tailscale page consumes the shared capability matrix and keeps account controls macOS-only", () => {
  const settings = src("components/SettingsView.tsx");
  const page = settings.slice(settings.indexOf("function TailscalePage()"), settings.indexOf("function ServerPage()"));
  assert.ok(page.length > 0, "TailscalePage must exist");

  // Capabilities come only from trusted desktop build + desktop api detection and lookup availability.
  assert.match(
    page,
    /tailscaleCapabilities\(\{[\s\S]{0,200}desktopBuild: import\.meta\.env\.RETE_DESKTOP === true,[\s\S]{0,120}apiKind: api\.kind,[\s\S]{0,120}platform: typeof navigator !== "undefined" \? navigator\.platform : "",[\s\S]{0,120}hasLookup:/,
  );
  // Mac account management remains gated on the accounts capability.
  assert.match(page, /tailscale\.accounts && <TailscaleAccounts\b/);
  // Platform status remains gated on the Windows/Linux status capability.
  assert.match(
    page,
    /tailscale\.platformStatus && settings && tailscalePeers && \([\s\S]{0,160}<TailscalePlatformStatus\b/,
  );
  assert.doesNotMatch(page, /\/Mac\/\.test|\/Win\/\.test|\/Linux\/\.test/);
  assert.doesNotMatch(page, /import\.meta\.env\.RETE_DESKTOP && api\.kind/);

  // The picker consumes capabilities from SettingsView; its own fallback fails closed.
  const form = settings.slice(settings.indexOf("function ServerForm("));
  assert.match(form, /tailscaleCapabilities\(\{[\s\S]{0,200}hasLookup: !!tailscalePeers/);
  assert.match(form, /capabilities=\{tailscale\}/);
  const picker = src("components/TailscalePicker.tsx");
  assert.match(picker, /capabilities\?: TailscaleCapabilities/);
  assert.match(picker, /const caps = capabilities \?\? tailscaleCapabilities\(\)/);
  assert.match(picker, /caps\.accounts &&/);
  assert.match(picker, /caps\.discovery && login !== "pending"/);
  assert.match(picker, /caps\.platform === "windows"/);
  assert.match(picker, /caps\.platform === "linux"/);
  assert.doesNotMatch(picker, /RETE_DESKTOP|\/Mac\/|\/Win\/|\/Linux\/|navigator\.platform/);

  // No account action was added to the platform status component; scope is explicit and has no tray claim.
  const status = src("components/TailscalePlatformStatus.tsx");
  assert.doesNotMatch(status, /TailscaleAccounts|onChanged|signIn|signOut|logout|login/i);
  assert.match(status, /data-testid="tailscale-platform-scope"/);
  assert.doesNotMatch(status, /tray|트레이/i);
  assert.match(status, /Tailscale app or client/);
  assert.match(status, /Tailscale 앱이나 클라이언트/);
});
