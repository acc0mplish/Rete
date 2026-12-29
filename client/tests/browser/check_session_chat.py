"""Exercise the synthetic chat panel with all browser assets fulfilled in memory."""

import asyncio
import json
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://session-chat.invalid"
HTML = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<main id="root"></main><script type="module" src="/fixture.js"></script>"""
BUNDLE = r"""
import react from '@vitejs/plugin-react';
import { build } from 'vite';
const [entry, enabled, profile] = process.argv.slice(1);
const routes = "\0virtual:rete-module-routes";
const backend = "\0fixture-chat-backend";
const result = await build({
  configFile: false, envDir: false, envFile: false, publicDir: false, logLevel: 'silent',
  define: { 'import.meta.env.VITE_RETE_LOCAL_SNIPPETS': JSON.stringify(enabled) },
  plugins: [react(), {
    name: 'synthetic-chat-runtime',
    enforce: 'pre',
    resolveId(id, importer) {
      if (id === 'virtual:rete-module-routes') return routes;
      if (importer?.endsWith('/lib/api.ts') &&
          (id === './backend/web' || id === './backend/tauri')) return backend;
    },
    load(id) {
      if (id === routes) return `
        export const BUILD_PROFILE = ${JSON.stringify(profile)};
        export const EXCLUDED_MODULE_IDS = [];
        export const ACTIVE_MODULE_ROUTES = [];
      `;
      if (id === backend) return `
        export const webBackend = () => ({ kind: 'web' });
        export const tauriBackend = () => { throw new Error('Unexpected desktop backend'); };
      `;
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: {
      input: entry,
      output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' },
    },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item =>
  ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]))));
"""


async def bundle(entry="session-chat.js", enabled="0", profile="full"):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE,
        f"tests/browser/{entry}", enabled, profile, cwd=CLIENT,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise RuntimeError("Chat fixture bundle failed")
    assets = json.loads(stdout)
    if not {"/fixture.js", "/fixture.css"} <= assets.keys():
        raise RuntimeError("Missing chat fixture assets")
    if enabled == "0" and (
        set(assets) != {"/fixture.js", "/fixture.css"}
        or "Insert local snippet" in assets["/fixture.js"]
        or ".snippet-picker" in assets["/fixture.css"]
    ):
        raise RuntimeError("Unexpected snippets in the plain chat bundle")
    if enabled == "1" and ".snippet-picker" not in assets["/fixture.css"]:
        raise RuntimeError("Missing snippets in the enabled chat bundle")
    content_types = {".js": "text/javascript", ".css": "text/css"}
    return {ORIGIN + "/": (HTML, "text/html")} | {
        ORIGIN + path: (body, content_types[Path(path).suffix]) for path, body in assets.items()
    }


async def open_fixture(context, assets):
    unexpected = []
    page_errors = []

    async def route_asset(route):
        asset = assets.get(route.request.url)
        if not asset or route.request.method != "GET":
            unexpected.append(True)
            await route.abort()
            return
        body, content_type = asset
        await route.fulfill(body=body, content_type=content_type, headers={
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
            "img-src data:; form-action 'none'; base-uri 'none'",
        })

    async def reject_socket(route):
        unexpected.append(True)
        await route.close(code=1008)

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda _error: page_errors.append(True))
    await page.add_init_script("""
        window.fixtureCspViolation = false;
        document.addEventListener("securitypolicyviolation", () => {
            window.fixtureCspViolation = true;
        });
    """)
    await page.goto(ORIGIN + "/")

    async def check_activity():
        if await page.evaluate("window.fixtureCspViolation") or unexpected or page_errors:
            raise RuntimeError("Unexpected chat browser activity")

    return page, check_activity


async def exercise(context, assets, expect):
    page, check_activity = await open_fixture(context, assets)
    host = page.get_by_role("region", name="Session chat", exact=True)
    controller = page.get_by_role("region", name="세션 채팅", exact=True)
    await expect(host.get_by_role("button", name="Send")).to_be_disabled()
    text = '<img id="chat-markup" src="https://session-chat.invalid/image"> 안녕하세요'
    await host.get_by_label("Message").fill(text)
    await host.get_by_role("button", name="Send").press("Enter")
    await expect(controller.get_by_text(text, exact=True)).to_be_visible()
    await expect(page.locator("#chat-markup")).to_have_count(0)
    if not await page.evaluate("document.documentElement.scrollWidth <= innerWidth"):
        raise RuntimeError("Chat panel overflows the viewport")
    await controller.get_by_label("메시지").fill("Reply")
    await controller.get_by_role("button", name="보내기").click()
    await expect(host.get_by_text("Reply", exact=True)).to_be_visible()
    await controller.get_by_role("button", name="채팅 지우기").click()
    await expect(controller.get_by_text("메시지가 없습니다.")).to_be_visible()
    await expect(host.get_by_text("Reply", exact=True)).to_be_visible()
    await host.get_by_label("Message").fill("Discard this draft")
    await page.evaluate("window.sessionChatFixture.setEnabled(false)")
    await expect(host.get_by_role("status")).to_have_text("Chat is unavailable.")
    await expect(controller.get_by_role("status")).to_have_text("채팅을 사용할 수 없습니다.")
    await expect(host.get_by_role("log")).to_have_count(0)
    await page.evaluate("window.sessionChatFixture.setEnabled(true)")
    await expect(host.get_by_label("Message")).to_have_value("")
    await expect(host.get_by_text("No messages yet.")).to_be_visible()
    if await page.evaluate("[localStorage.length, sessionStorage.length]") != [0, 0]:
        raise RuntimeError("Unexpected chat browser storage")
    await check_activity()


async def run():
    from playwright.async_api import async_playwright, expect

    assets = await bundle()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            context = await browser.new_context(
                service_workers="block", viewport={"width": 320, "height": 800},
            )
            context.set_default_timeout(5000)
            await exercise(context, assets, expect)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
