"""Check real web Settings language persistence across isolated Chrome restarts."""

import asyncio
import os
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT_ROOT = Path(__file__).resolve().parents[2]
STEP_TIMEOUT_MS = 10_000
WARNING = (
    "The language changed in this window, but some preferences may not have "
    "been saved. Select Retry saving language, then restart and check the setting."
)
KOREAN_WARNING = (
    "현재 창의 언어는 변경됐지만 일부 환경설정이 저장되지 않았을 수 있습니다. "
    "‘언어 저장 다시 시도’를 누른 뒤 재시작해 설정을 확인하세요."
)

VITE_SERVER = r"""
import { createServer } from "vite";
import { resolve } from "node:path";

const entry = "/__language_restart.jsx";
const entryId = resolve("." + entry);
const routesId = "\0virtual:rete-module-routes";
const html = `<!doctype html><meta charset="utf-8">
  <div id="root"></div><script type="module" src="${entry}"></script>`;
const mount = `
import { createRoot } from "react-dom/client";
import { SettingsView } from "/src/components/SettingsView.tsx";
import { WallpaperProvider } from "/src/components/Wallpaper.tsx";
import { api } from "/src/lib/api.ts";
import "/src/styles.css";

if (api.kind !== "web" || api.serverSettings) throw new Error("Expected web settings");
createRoot(document.getElementById("root")).render(
  <WallpaperProvider visible={false}><SettingsView /></WallpaperProvider>
);
`;

const server = await createServer({
  configFile: false,
  envFile: false,
  appType: "custom",
  publicDir: false,
  logLevel: "silent",
  cacheDir: process.argv[1],
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  optimizeDeps: {
    entries: [],
    include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"],
  },
  server: {
    host: "127.0.0.1", port: 0, strictPort: true,
    hmr: false, ws: false, watch: null,
    fs: { allow: [process.cwd(), process.argv[1]] },
  },
  plugins: [{
    name: "language-restart-fixture",
    resolveId(id) {
      if (id === entry) return entryId;
      if (id === "virtual:rete-module-routes") return routesId;
    },
    load(id) {
      if (id === entryId) return mount;
      // Remote module entry points are outside this Settings-only mount.
      if (id === routesId) return `
        export const BUILD_PROFILE = "full";
        export const EXCLUDED_MODULE_IDS = [];
        export const ACTIVE_MODULE_ROUTES = [];
      `;
    },
    configureServer(vite) {
      vite.middlewares.use((request, response, next) => {
        if (request.url !== "/") return next();
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end(html);
      });
    },
  }],
});
await server.listen();
console.log("LANGUAGE_RESTART_PORT=" + server.httpServer.address().port);
"""

IGNORE_LANGUAGE_WRITES = """() => {
    const original = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === "rete.language") return;
        return original.call(this, key, value);
    };
    window.restoreLanguageWrites = () => {
        Storage.prototype.setItem = original;
        delete window.restoreLanguageWrites;
    };
}"""


async def vite_origin(process):
    prefix = b"LANGUAGE_RESTART_PORT="
    while line := await process.stdout.readline():
        if line.startswith(prefix):
            return f"http://127.0.0.1:{int(line[len(prefix):])}"
    raise RuntimeError("Vite exited before reporting its port")


async def stop_vite(process):
    if process.returncode is not None:
        return
    try:
        process.terminate()
    except ProcessLookupError:
        pass
    try:
        await asyncio.wait_for(process.wait(), timeout=5)
    except TimeoutError:
        try:
            process.kill()
        except ProcessLookupError:
            pass
        await process.wait()


@asynccontextmanager
async def chrome_page(playwright, profile, origin, locale, environment):
    async def route_http(route):
        if not route.request.url.startswith(origin + "/"):
            await route.abort()
            return
        # Playwright routing only sees the first request in a redirect chain.
        response = await route.fetch(max_redirects=0, timeout=STEP_TIMEOUT_MS)
        try:
            if 300 <= response.status < 400:
                await route.abort()
            else:
                await route.fulfill(response=response)
        finally:
            await response.dispose()

    async def close_socket(socket):
        await socket.close()

    context = await playwright.chromium.launch_persistent_context(
        profile, channel="chrome", headless=True, locale=locale,
        service_workers="block", timeout=STEP_TIMEOUT_MS, env=environment,
        args=[
            "--no-proxy-server",
            "--disable-background-networking",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ],
    )
    try:
        context.set_default_timeout(STEP_TIMEOUT_MS)
        await context.route("**/*", route_http)
        await context.route_web_socket("**/*", close_socket)
        page = context.pages[0]
        page_errors = []
        page.on("pageerror", lambda _: page_errors.append(True))
        await page.goto(origin + "/", timeout=STEP_TIMEOUT_MS)
        yield page
        if page_errors:
            raise RuntimeError("Settings raised a browser error")
    finally:
        await asyncio.wait_for(context.close(), timeout=10)


def language_select(page):
    return page.locator('select[aria-label="Language"], select[aria-label="언어"]')


async def check_language(page, selected, stored):
    await expect(language_select(page)).to_have_value(selected, timeout=STEP_TIMEOUT_MS)
    await expect(page.locator("html")).to_have_attribute(
        "lang", selected, timeout=STEP_TIMEOUT_MS
    )
    if await page.evaluate('localStorage.getItem("rete.language")') != stored:
        raise AssertionError(f"Unexpected stored language with UI set to {selected}")


async def check_save_retry(page, selected, stored, message, button_label):
    await page.evaluate(IGNORE_LANGUAGE_WRITES)
    await language_select(page).select_option(selected)
    warning = page.get_by_role("alert").filter(has_text=message)
    retry = page.get_by_test_id("language-save-retry")
    await expect(warning).to_have_text(message, timeout=STEP_TIMEOUT_MS)
    await expect(retry).to_have_text(button_label)
    await check_language(page, selected, stored)
    await page.evaluate("window.restoreLanguageWrites()")
    await retry.click()
    await expect(warning).to_have_count(0, timeout=STEP_TIMEOUT_MS)
    await expect(retry).to_have_count(0, timeout=STEP_TIMEOUT_MS)
    await check_language(page, selected, selected)


async def check_trust_recovery(page, origin):
    responses = iter([503, 403])

    async def respond(route):
        await route.fulfill(status=next(responses, 500), body="")

    await page.route(origin + "/api/management/trust", respond)
    await page.get_by_role("navigation", name="설정").get_by_role(
        "button", name="서버", exact=True
    ).click()
    status = page.get_by_role("status").filter(has_text="신뢰 상태를")
    retry = page.get_by_role("button", name="다시 시도", exact=True)
    await expect(status).to_have_text(
        "신뢰 상태를 불러오지 못했습니다. 관리 서버에 연결되어 있는지 확인한 뒤 ‘다시 시도’를 누르세요."
    )
    await retry.click()
    await expect(status).to_have_text(
        "신뢰 상태를 볼 수 없습니다. 이 서버가 신뢰 상태를 제공하는지, "
        "내 계정에 조회 권한이 있는지 조직 관리자에게 확인하세요."
    )
    await expect(retry).to_have_count(0)


async def check_restarts(playwright, profile, origin, environment):
    async with chrome_page(playwright, profile, origin, "en-US", environment) as page:
        await check_language(page, "en", None)
        await language_select(page).select_option("ko")
        await expect(language_select(page)).to_be_enabled(timeout=STEP_TIMEOUT_MS)
        await check_language(page, "ko", "ko")
        await expect(page.get_by_test_id("language-save-retry")).to_have_count(0)

    async with chrome_page(playwright, profile, origin, "en-US", environment) as page:
        await check_language(page, "ko", "ko")
        await check_save_retry(page, "en", "ko", WARNING, "Retry saving language")

    async with chrome_page(playwright, profile, origin, "ko-KR", environment) as page:
        await check_language(page, "en", "en")
        await check_save_retry(page, "ko", "en", KOREAN_WARNING, "언어 저장 다시 시도")

    async with chrome_page(playwright, profile, origin, "en-US", environment) as page:
        await check_language(page, "ko", "ko")
        await check_trust_recovery(page, origin)


async def run():
    with TemporaryDirectory(prefix="rete-language-restart-") as directory:
        temporary = Path(directory)
        profile = temporary / "profile"
        home = temporary / "home"
        home.mkdir()
        environment = {
            "PATH": os.environ.get("PATH", os.defpath),
            "HOME": str(home),
            "XDG_CONFIG_HOME": str(home / "config"),
            "XDG_CACHE_HOME": str(home / "cache"),
            "XDG_DATA_HOME": str(home / "data"),
        }
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER,
            str(temporary / "vite-cache"), cwd=CLIENT_ROOT, env=environment,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            origin = await asyncio.wait_for(vite_origin(process), timeout=20)
            async with async_playwright() as playwright:
                await asyncio.wait_for(
                    check_restarts(playwright, profile, origin, environment), timeout=90
                )
        finally:
            await stop_vite(process)


def main():
    # route.fetch uses the Playwright driver, which also inherits proxy variables.
    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    try:
        asyncio.run(run())
    except Exception as error:
        print(f"FAIL: web language restart check ({type(error).__name__})", file=sys.stderr)
        return 1
    print("PASS: both retried languages survived Chrome restarts; Korean trust recovery checked")
    return 0


if __name__ == "__main__":
    sys.exit(main())
