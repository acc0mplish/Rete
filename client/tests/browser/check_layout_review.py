"""Check virtual layout conflict review in isolated 320px Chrome contexts."""
import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright, expect
CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";
const routes = "\0virtual:rete-module-routes";
const backend = "\0fixture-web-backend";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [{
    name: "layout-review-runtime", enforce: "pre",
    resolveId(id) {
      if (id === "virtual:rete-module-routes") return routes;
      if (id === "./backend/web" || id === "./backend/tauri") return backend;
    },
    load(id) {
      if (id === backend) return 'export const tauriBackend = () => {throw Error("no desktop")}; export const webBackend = () => ({ kind: "web" });';
      if (id === routes) return `
        import * as displayExtension from "/src/modules/entries/display-extension.tsx";
        export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [];
        export const ACTIVE_MODULE_ROUTES = [{ module: "display.extension", load: async () => displayExtension }];
      `;
    },
  }],
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: { input: "tests/browser/layout-review.js", output: {
      codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]",
    } },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing layout review fixture bundle");
files.set("/", '<!doctype html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root"></div><script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    return res.writeHead(403).end();
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; " +
      "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""
async def exercise(context, origin, lang):
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    failures = []
    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()
    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("window.policyViolations = []; addEventListener('securitypolicyviolation', e => window.policyViolations.push(e.violatedDirective));")
    await page.goto(origin + "/")
    actions = {
        "ko": ("가상 디스플레이", "모두 제거하고 자동 설정 사용", "배치 적용", "보고된 화면 배치가 변경"),
        "en": ("Virtual display", "Remove all and use auto", "Apply layout", "The reported display layout changed")}
    title, clear_name, apply_name, warning = actions[lang]
    panel = page.get_by_role("form", name=title, exact=True)
    clear = panel.get_by_role("button", name=clear_name, exact=True)
    apply = panel.locator(".virtual-actions").get_by_role("button", name=apply_name, exact=True)
    confirm = page.get_by_test_id("virtual-layout-confirm")
    cancel = page.get_by_test_id("virtual-layout-cancel")
    conflict = panel.get_by_test_id("virtual-layout-conflict")
    async def calls(expected):
        assert await page.evaluate("window.layoutFixture.calls") == expected
    async def fits(*controls):
        assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= 320")
        for control in controls:
            box = await control.bounding_box()
            assert box and box["x"] >= 0 and box["x"] + box["width"] <= 320, box
    async def review(button):
        await button.click()
        await calls([])
        await expect(confirm).to_be_visible()
        await expect(cancel).to_be_visible()
        await fits(panel, confirm, cancel)
    async def dismissed():
        await expect(confirm).to_be_hidden()
        await expect(cancel).to_be_hidden()
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    width = panel.locator('input[name="width"]')
    await expect(width).to_have_value("1920")
    await expect(panel.locator(".extension-position")).to_be_visible()
    await expect(conflict).to_contain_text(warning)
    await dismissed()
    await review(clear)
    await cancel.click()
    await dismissed()
    await calls([])
    await width.fill("1600")
    await review(apply)
    await confirm.press("Escape")
    await dismissed()
    await calls([])
    confirm_names = {"ko": ("레이아웃 적용", "레이아웃 지우기"), "en": ("Apply layout", "Clear layout")}
    for first, second in ((apply, apply), (clear, clear), (apply, clear), (clear, apply)):
        await review(first)
        await expect(cancel).to_be_focused()
        await review(second)
        await expect(confirm).to_have_text(confirm_names[lang][0 if second is apply else 1])
        await expect(cancel).to_be_focused()
        await page.keyboard.press("Escape")
        await dismissed()
        await calls([])
    settings = {"width": 1600, "height": 1080, "scale": 100, "follow": False}
    payload = [{"position": "right", "settings": settings}]
    for action in (apply, clear):
        await review(action)
        await page.evaluate("window.layoutFixture.replaceReport()")
        await confirm.click()
        await calls([])
        await page.evaluate("window.layoutFixture.reset(true)")
        await width.fill("1600")
    for action, monitors in ((apply, payload), (clear, [])):
        await review(action)
        await confirm.click()
        await dismissed()
        await calls([{"sid": 7, "monitors": monitors}])
        await page.evaluate("window.layoutFixture.reset(true)")
        await width.fill("1600")
    reasons = await page.evaluate("window.layoutFixture.reasonLabels")
    status = panel.get_by_test_id("virtual-restore-reason")
    for reason, labels in reasons.items():
        await page.evaluate("reason => window.layoutFixture.reset(true, reason)", reason)
        await expect(status).to_contain_text(labels[lang == "en"])
        await expect(status).to_have_attribute("lang", lang)
        await fits(panel, status)
        await calls([])
    await dismissed()
    await page.evaluate("window.layoutFixture.reset(false)")
    await expect(conflict).to_have_count(0)
    await expect(status).to_have_count(0)
    await width.fill("1600")
    await apply.click()
    await dismissed()
    await calls([{"sid": 7, "monitors": payload}])
    await clear.click()
    await dismissed()
    await calls([{"sid": 7, "monitors": payload}, {"sid": 7, "monitors": []}])
    await fits(panel)
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures
async def run():
    with TemporaryDirectory(prefix="rete-layout-review-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE)
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
                try:
                    for lang, locale in (("ko", "ko-KR"), ("en", "en-US")):
                        context = await browser.new_context(locale=locale, service_workers="block",
                            reduced_motion="reduce", viewport={"width": 320, "height": 800})
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", lang), 30)
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()
if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: 320px Korean/English virtual layout conflict review")
