"""Exercise the real toolbar and input queue with a synthetic desktop in Chrome."""

import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";

const backend = "\0text-send-fixture-backend";
const routes = "\0virtual:rete-module-routes";
const files = new Map();
for (const [name, flag, policy, managed] of [
  ["enabled", "1", "allow", null], ["disabled", "0", "allow", null],
  ["unknown", "1", undefined, null], ["managed", "1", "allow", 60000],
]) {
  const result = await build({
    configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
    logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
    define: {
      "import.meta.env.VITE_RETE_TEXT_SEND": JSON.stringify(flag),
      "import.meta.env.VITE_RETE_TEXT_SEND_POLICY": JSON.stringify(policy) ?? "undefined",
      "__RETE_APP_LOCK_MS__": JSON.stringify(managed),
    },
    plugins: [{
      name: "text-send-fixture", enforce: "pre",
      resolveId(id) {
        if (id === "./riv-module.ts") return "virtual:text-send-no-riv";
        if (id === "virtual:rete-module-routes") return routes;
        if (id === "./backend/web" || id === "./backend/tauri") return backend;
      },
      load(id) {
        if (id === "virtual:text-send-no-riv") return "export const rivBackend = Promise.resolve(null);";
        if (id === backend) return 'export const tauriBackend = () => {throw Error("No native backend")}; export const webBackend = () => ({ kind: "web" });';
        if (id === routes) return 'export const BUILD_PROFILE = "full"; export const EXCLUDED_MODULE_IDS = []; export const ACTIVE_MODULE_ROUTES = [];';
      },
    }],
    build: {
      write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: () => true,
      rolldownOptions: {
        input: "tests/browser/text-send.js",
        output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
      },
    },
  });
  const types = { "fixture.js": "text/javascript", "fixture.css": "text/css" };
  for (const item of result.output) {
    if (Object.hasOwn(types, item.fileName)) {
      files.set("/" + name + "/" + item.fileName, [
        types[item.fileName], item.type === "chunk" ? item.code : item.source,
      ]);
    }
  }
  files.set("/" + name + "/", ["text/html", '<!doctype html><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="icon" href="data:,"><link rel="stylesheet" href="fixture.css">' +
    '<div id="root"></div><script type="module" src="fixture.js"></script>']);
}
const server = createServer((request, response) => {
  const file = files.get(request.url);
  if (!file || request.method !== "GET" || request.headers.host !== "127.0.0.1:" + server.address().port ||
      request.headers.cookie || request.headers.authorization) return response.writeHead(403).end();
  response.writeHead(200, {
    "Content-Type": file[0] + "; charset=utf-8", "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
  }).end(file[1]);
});
server.listen(0, "127.0.0.1", () => process.stdout.write(server.address().port + "\n"));
"""


async def exercise(page, origin, korean):
    title = "텍스트 입력" if korean else "Type text"
    send_label = "원격 데스크톱에 입력" if korean else "Type on remote desktop"
    toggle = page.get_by_role("button", name=title, exact=True)
    dialog = page.get_by_role("dialog", name=title)
    field = dialog.get_by_role("textbox")
    send = dialog.get_by_role("button", name=send_label)

    alert = dialog.get_by_role("alert")

    async def drain():
        return await page.evaluate("fixture.drain()")

    async def open_empty():
        await toggle.click()
        await expect(field).to_have_value("")
        await expect(alert).to_have_count(0)
        await expect(send).to_be_disabled()

    for build in ("disabled", "unknown", "managed"):
        await page.goto(f"{origin}/{build}/")
        await expect(page.locator(".toolbar").first).to_be_visible()
        await expect(toggle).to_have_count(0)
    await page.goto(f"{origin}/enabled/")
    await expect(toggle).to_have_count(1)
    await open_empty()
    await expect(field).to_be_focused()
    await expect(field).to_have_attribute("autocomplete", "off")
    await expect(field).to_have_attribute("spellcheck", "false")
    assert await field.evaluate("""el => el.dispatchEvent(new ClipboardEvent("paste", {
      bubbles: true, cancelable: true,
    }))""")
    await page.keyboard.insert_text("가" * 511 + "🙂")
    cdp = await page.context.new_cdp_session(page)
    await cdp.send("Input.imeSetComposition", {"text": "봄", "selectionStart": 1, "selectionEnd": 1})
    await expect(send).to_be_disabled()
    assert await drain() == []
    await cdp.send("Input.insertText", {"text": "봄"})
    await expect(send).to_be_enabled()
    await field.press("Enter")
    await page.keyboard.insert_text("Day")
    assert await drain() == []
    await send.click()
    await expect(dialog).to_have_count(0)
    assert await drain() == [
        {"type": "text", "text": "가" * 511 + "🙂"}, {"type": "text", "text": "봄\rDay"},
    ]

    boundary = "가" * 16_382 + "🙂"
    await open_empty()
    await page.keyboard.insert_text(boundary + "봄")
    assert await field.evaluate("el => el.value.length") == 16_385
    await expect(alert).to_contain_text("최대 16,384" if korean else "Text too long")
    await expect(send).to_be_disabled()
    assert await drain() == []
    await field.press("Backspace")
    await expect(alert).to_have_count(0)
    assert await drain() == []
    await send.click()
    assert "".join(event["text"] for event in await drain()) == boundary

    for block, restore in [
        ("fixture.change({mode:'viewOnly'})", "fixture.change({mode:'desktop'})"),
        ("fixture.change({viewOnlyLocked:null})", "fixture.change({viewOnlyLocked:false})"),
        ("fixture.change({annotating:true})", "fixture.change({annotating:false})"),
        ("fixture.switchAway()", "fixture.switchBack()"),
        ("fixture.change({state:'reconnecting'})", "fixture.change({state:'live', qualityConnectionId:2})"),
    ]:
        await open_empty()
        await field.fill(boundary + "봄" if korean else "Spring")
        await page.evaluate(block)
        await expect(toggle).to_have_count(0)
        await page.evaluate(restore)
        assert await drain() == []

    for failure in ("failNext", "replaceOnQueue"):
        await open_empty()
        await field.fill("Spring")
        await page.evaluate(f"fixture.{failure}()")
        await send.click()
        await expect(dialog).to_have_count(0)
        assert await drain() == []
    await open_empty()
    await field.fill(boundary + "봄")
    await field.press("Escape")
    await expect(dialog).to_have_count(0)
    await open_empty()
    await field.press("Escape")
    assert await drain() == []
    assert await page.evaluate("localStorage.length === 0 && sessionStorage.length === 0")


async def run():
    with TemporaryDirectory(prefix="rete-text-send-") as directory:
        env = {key: directory for key in ("HOME", "USERPROFILE", "TMPDIR")}
        env["PATH"] = os.environ.get("PATH", os.defpath)
        server = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(server.stdout.readline(), 60))
            origin = f"http://127.0.0.1:{port}"
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(channel="chrome", env=env, args=[
                    "--disable-background-networking", "--disable-component-update", "--disable-sync",
                    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                ])
                try:
                    for locale in ("en-US", "ko-KR"):
                        context = await browser.new_context(locale=locale, service_workers="block",
                                                            viewport={"width": 320, "height": 760})
                        unexpected = []

                        async def route(request_route):
                            request = request_route.request
                            if request.method == "GET" and request.url.startswith(origin + "/"):
                                await request_route.continue_()
                            else:
                                unexpected.append("Unexpected HTTP request")
                                await request_route.abort()

                        async def reject_socket(socket):
                            unexpected.append("Unexpected WebSocket")
                            await socket.close()

                        await context.route("**/*", route)
                        await context.route_web_socket("**/*", reject_socket)
                        page = await context.new_page()
                        page.on("pageerror", lambda error: unexpected.append(str(error)))
                        page.set_default_timeout(5000)
                        await asyncio.wait_for(exercise(page, origin, locale == "ko-KR"), 45)
                        assert not unexpected, unexpected
                        await context.close()
                finally:
                    await browser.close()
        finally:
            if server.returncode is None:
                server.kill()
            await server.wait()


if __name__ == "__main__":
    asyncio.run(run())
