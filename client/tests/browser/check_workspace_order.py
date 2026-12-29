"""Check PRD-406 with installed Vite and Playwright Chrome on loopback."""

import asyncio
import os
import re
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
KEY = "rete.ui.workspace-layout.v1"
OPT_IN = "rete.ui.workspace.v1"
DEFAULT_ORDER = [1, 2, 3, 4, 5]
MOVED_ORDER = [2, 1, 3, 4, 5]
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  define: { "import.meta.env.VITE_RETE_WORKSPACE_LAYOUT": '"1"' },
  plugins: [{
    name: "workspace-fixture",
    enforce: "pre",
    resolveId(id, importer) {
      if (id.endsWith("/local-tools")) return "\0workspace-tools";
      if (!importer?.endsWith("/GridView.tsx")) return;
      if (["../lib/store", "../lib/actions", "../lib/messages", "./SessionView"].includes(id)) {
        return "\0workspace:" + id;
      }
    },
    load(id) {
      switch (id) {
        case "\0workspace-tools":
          return "export const useLocalToolEnabled = (tool) => tool === 'ui.workspace' && localStorage.getItem('rete.ui.workspace.v1') === '1';";
        case "\0workspace:../lib/store":
          return `
            const fail = () => { throw new Error("Unexpected session action"); };
            const sessions = Array.from({ length: location.pathname === "/empty" ? 0 : 5 },
              (_, index) => ({ id: String(index + 1), state: "live" }));
            const state = { sessions, parkedTabs: [], servers: [] };
            export const store = { goHome: fail, setView: fail };
            export const isDesktop = () => true;
            export const useStore = (select) => select(state);
            export const useSession = () => {};
            export const useSessionTitle = (session) => session.id;
          `;
        case "\0workspace:../lib/actions":
          return "export const fmtCode = () => ''; export const closeTab = () => { throw new Error('Unexpected close'); };";
        case "\0workspace:../lib/messages":
          return "export const sessionStateText = () => '';";
        case "\0workspace:./SessionView":
          return "export const CanvasHost = ({ interactive }) => { if (interactive) throw new Error('Unexpected input'); return null; };";
      }
    },
  }],
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/workspace-order.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) {
  throw new Error("Missing workspace fixture bundle");
}
const document = '<!doctype html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root"></div><script type="module" src="/fixture.js"></script>';
const types = {
  "/": "text/html", "/home": "text/html", "/empty": "text/html",
  "/fixture.js": "text/javascript", "/fixture.css": "text/css",
};
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    res.writeHead(403).end();
    return;
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; " +
      "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
  }).end(files.get(req.url) ?? document);
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""


async def check_width(page):
    assert await page.evaluate("""() => {
      const panel = document.querySelector(".workspace-layout");
      const tabs = document.querySelector(".workspace-tabs");
      return innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
        [panel, tabs].filter(Boolean).every((element) => element.scrollWidth <= element.clientWidth);
    }"""), "Workspace overflows the 320px viewport"


async def check_grid(page, order, columns):
    grid = page.locator(".grid")
    await expect(grid).to_be_visible()
    if order:
        await expect(grid.locator(".tile-name")).to_have_text([str(slot) for slot in order])
    else:
        await expect(grid.locator(".tile-name")).to_have_count(0)
    await expect(grid).to_have_css("--cols", str(columns))
    rendered_columns = await grid.evaluate(
        "(grid) => getComputedStyle(grid).gridTemplateColumns.split(/\\s+/).length"
    )
    assert rendered_columns == (1 if page.viewport_size["width"] <= 540 else columns)


async def exercise(context, origin, lang):
    allowed = {origin + path for path in ("/", "/home", "/empty", "/fixture.js", "/fixture.css")}
    failures = []

    async def restrict(route):
        request = route.request
        if request.method == "GET" and request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    async def new_page():
        page = await context.new_page()
        page.on("pageerror", lambda error: failures.append(str(error)))
        page.on("console", lambda message: failures.extend([message.text] if message.type == "error" else []))
        return page

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    await context.add_init_script("""(() => {
      window.workspaceReads = 0;
      const read = Storage.prototype.getItem;
      Storage.prototype.getItem = function (key) {
        if (key === "rete.ui.workspace-layout.v1") window.workspaceReads++;
        return read.call(this, key);
      };
    })();""")
    context.set_default_timeout(TIMEOUT_MS)
    page = await new_page()

    async def write(key, value):
        await page.evaluate("([key, value]) => localStorage.setItem(key, JSON.stringify(value))", [key, value])

    pattern = re.compile("[가-힣]" if lang == "ko" else r"^[ -~]*[A-Za-z][ -~]*$")
    await page.goto(origin + "/")
    await check_grid(page, DEFAULT_ORDER, 3)
    await expect(page.locator(".workspace-layout")).to_have_count(0)
    assert await page.evaluate("window.workspaceReads") == 0
    await write(OPT_IN, 1)
    await page.reload()
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    summary = page.locator(".workspace-layout > summary")
    await expect(summary).to_have_text(pattern)
    await summary.press("Enter")

    slot = page.get_by_test_id("workspace-slot")
    earlier = page.get_by_test_id("workspace-earlier")
    later = page.get_by_test_id("workspace-later")
    save = page.get_by_test_id("workspace-save")
    for control in (slot, earlier, later, save, page.get_by_test_id("workspace-restore")):
        await expect(control).to_be_visible()
        await expect(control).to_have_accessible_name(pattern)

    await check_grid(page, DEFAULT_ORDER, 3)
    await expect(earlier).to_be_disabled()
    await later.press("Enter")
    await page.get_by_role("combobox").first.select_option("2")
    await check_grid(page, MOVED_ORDER, 2)
    await check_width(page)
    assert await page.evaluate("(key) => localStorage.getItem(key)", KEY) is None
    await save.press("Enter")
    saved = {"version": 3, "columns": 2, "tabCount": 5, "order": MOVED_ORDER, "selectedSlot": 1}
    assert await page.evaluate("(key) => JSON.parse(localStorage.getItem(key))", KEY) == saved

    await page.close()
    page = await new_page()
    await page.goto(origin + "/home")
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    tabs = page.get_by_role("tab")
    panel = page.get_by_role("tabpanel")
    label = (lambda slot: f"{slot}번 작업 탭") if lang == "ko" else (lambda slot: f"Workspace tab {slot}")
    await expect(tabs).to_have_text([label(slot) for slot in MOVED_ORDER])
    await expect(tabs.nth(1)).to_have_attribute("aria-selected", "true")
    await expect(tabs.first).to_have_attribute("tabindex", "-1")
    await expect(panel).to_have_accessible_name(label(1))
    await expect(panel).to_have_text("연결 끊김" if lang == "ko" else "Disconnected")
    await expect(page.get_by_role("tablist")).to_have_css("grid-template-columns", re.compile(r"^\S+ \S+$"))
    await tabs.nth(1).press("ArrowRight")
    await expect(tabs.nth(2)).to_be_focused()
    await expect(panel).to_have_accessible_name(label(3))
    await tabs.nth(2).press("End")
    await expect(tabs.last).to_be_focused()
    await tabs.last.press("ArrowRight")
    await expect(tabs.first).to_be_focused()
    await expect(panel).to_have_accessible_name(label(2))
    await tabs.last.click()
    await expect(panel).to_have_accessible_name(label(5))
    await page.locator(".workspace-layout > summary").press("Enter")
    await page.get_by_test_id("workspace-save").press("Enter")
    await page.reload()
    await expect(panel).to_have_accessible_name(label(5))
    await check_width(page)

    await page.set_viewport_size({"width": 1200, "height": 800})
    await page.goto(origin + "/")
    await expect(page.locator(".workspace-layout")).to_be_visible()
    await check_grid(page, MOVED_ORDER, 2)
    await expect(page.get_by_role("tab")).to_have_count(0)
    await page.locator(".workspace-layout > summary").press("Enter")
    await page.get_by_role("combobox").first.select_option("4")
    await check_grid(page, MOVED_ORDER, 4)
    await page.get_by_test_id("workspace-restore").press("Enter")
    await check_grid(page, MOVED_ORDER, 2)

    await write(KEY, {"version": 1, "columns": 1, "tabCount": 4})
    await page.reload()
    await expect(page.locator(".workspace-layout")).to_be_visible()
    await check_grid(page, DEFAULT_ORDER, 3)
    await write(KEY, saved)

    await page.goto(origin + "/empty")
    await page.locator(".workspace-layout > summary").press("Enter")
    await check_grid(page, [], 1)
    await expect(page.get_by_test_id("workspace-save")).to_have_count(0)
    await expect(page.locator(".workspace-layout [role=status]")).to_have_text(
        "저장된 배치의 탭 수가 현재 탭 수와 다릅니다." if lang == "ko"
        else "The saved layout has a different tab count."
    )

    await page.set_viewport_size({"width": 320, "height": 800})
    for legacy, order in [
        ({"version": 1, "columns": 2, "tabCount": 4}, [1, 2, 3, 4]),
        ({"version": 2, "columns": 2, "tabCount": 5, "order": MOVED_ORDER}, MOVED_ORDER),
    ]:
        await write(KEY, legacy)
        await page.goto(origin + "/home")
        await expect(tabs).to_have_text([label(slot) for slot in order])
        await expect(panel).to_have_accessible_name(label(order[0]))

    await write(KEY, {"version": 3, "columns": 1, "tabCount": 0, "order": [], "selectedSlot": None})
    await page.reload()
    await expect(page.locator(".workspace-layout")).to_be_visible()
    await expect(tabs).to_have_count(0)
    await expect(panel).to_have_count(0)

    invalid_message = ("저장된 배치가 올바르지 않습니다." if lang == "ko"
                       else "The saved layout is invalid.")
    for invalid in ({**saved, "order": [2, 2, 3, 4, 5]}, {**saved, "selectedSlot": 0}, {**saved, "extra": True}):
        await write(KEY, invalid)
        await page.reload()
        await page.locator(".workspace-layout > summary").press("Enter")
        await expect(page.locator(".workspace-layout [role=status]")).to_have_text(invalid_message)
        await expect(tabs).to_have_count(0)
        await check_width(page)

    await write(KEY, saved)
    await write(OPT_IN, 0)
    await page.reload()
    await expect(page.locator("main.main")).to_be_attached()
    await expect(page.locator(".workspace-layout")).to_have_count(0)
    await expect(tabs).to_have_count(0)
    assert await page.evaluate("window.workspaceReads") == 0
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-workspace-order-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    for lang, locale in (("ko", "ko-KR"), ("en", "en-US")):
                        context = await browser.new_context(
                            locale=locale, service_workers="block",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", lang), 60)
                        finally:
                            await context.close()
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: workspace tabs, desktop grid, and restart in Korean and English")
