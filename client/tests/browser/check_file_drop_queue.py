"""Offline PRD-547 generated browser File and drag event fixture."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://file-drop-queue.test"
WAIT = 5_000
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script>"""
ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1H0z"/></svg>'
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'none'; form-action 'none'"
VITE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "silent",
  define: { "import.meta.env.VITE_RETE_BROWSER_FILE_DROP": '"1"' },
  cacheDir: process.argv[1], oxc: { jsx: { runtime: "automatic" } },
  build: { target: "esnext", write: false, modulePreload: false,
    rolldownOptions: { input: "tests/browser/file-drop-queue.js", output: { codeSplitting: false } } },
});
const chunks = result.output.filter(item => item.type === "chunk");
const styles = result.output.filter(item => item.type === "asset" && item.fileName.endsWith(".css"));
if (chunks.length !== 1 || !chunks[0].isEntry || styles.length !== 1) throw new Error("Invalid fixture bundle");
process.stdout.write(JSON.stringify([chunks[0].code, String(styles[0].source)]));
"""
COPY = {
    "en": ("Browser file drop", "Allow reading and local staging", "Staged in local test queue", "Allow reading again"),
    "ko": ("브라우저 파일 드롭", "파일 읽기 및 로컬 보관 허용", "로컬 테스트 대기열에 보관됨", "파일 다시 읽기 허용"),
}


def require(condition, reason):
    if not condition:
        raise AssertionError(reason)


async def exercise(context, bundle, lang):
    errors = []
    url = f"{ORIGIN}/?lang={lang}"
    assets = {
        url: (HTML, "text/html"), f"{ORIGIN}/fixture.js": (bundle[0], "text/javascript"),
        f"{ORIGIN}/fixture.css": (bundle[1], "text/css"), f"{ORIGIN}/favicon.svg": (ICON, "image/svg+xml"),
    }

    async def serve(route):
        asset = assets.get(route.request.url)
        if route.request.method != "GET" or asset is None:
            errors.append("unexpected request")
            await route.abort()
            return
        await route.fulfill(body=asset[0], content_type=asset[1], headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        errors.append("unexpected socket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(WAIT)
    page.on("pageerror", lambda _: errors.append("page error"))
    page.on("download", lambda _: errors.append("unexpected download"))
    page.on("console", lambda msg: errors.append("console error or private content")
            if msg.type == "error" or "synthetic-private-" in msg.text else None)
    await page.add_init_script("""
      window.fixtureViolations = [];
      addEventListener("securitypolicyviolation", event => fixtureViolations.push(event.violatedDirective));
      Object.defineProperty(navigator, "clipboard", {
        get() { fixtureViolations.push("clipboard access"); throw new Error("clipboard disabled"); },
      });
    """)
    await page.goto(url)
    title, approval, staged, retry = COPY[lang]
    panel = page.get_by_role("region", name=title)
    status = panel.get_by_test_id("browser-drop-status")
    approve = panel.get_by_test_id("browser-drop-approve")
    row = panel.get_by_test_id("browser-drop-row-0")
    clear = panel.get_by_test_id("browser-drop-clear")
    evaluate = page.evaluate

    async def width():
        require(await panel.evaluate("""panel => {
          const width = document.documentElement.clientWidth;
          return width === 320 && document.documentElement.scrollWidth === width
            && getComputedStyle(panel).getPropertyValue("--klic-component-block-color-text").trim() !== ""
            && [panel, ...panel.querySelectorAll("li, button, progress")].every(el => {
              const box = el.getBoundingClientRect();
              return box.left >= 0 && box.right <= width;
            });
        }"""), "320px KLIC layout")

    await expect(panel).to_have_attribute("lang", lang)
    require(await evaluate("!navigator.onLine"), "fixture must be offline")
    require(await evaluate('fileDropFixture.drop("files", true)'), "drop outside the target was captured")
    for patch, kind, reason in [
        ({}, "files", "disabled"),
        ({"enabled": True, "direction": "download"}, "files", "direction"),
        ({"direction": "upload", "filePolicy": "downloadOnly"}, "files", "policy"),
        ({"filePolicy": "allow", "negotiated": {"independent": False, "clipboard": True}}, "files", "unsupported"),
        ({"negotiated": {"independent": True, "clipboard": False}}, "mixed", "invalid"),
        ({}, "text", "invalid"),
        ({"route": "relay"}, "large", "relayLimit"),
    ]:
        await evaluate("([patch, kind]) => { fileDropFixture.update(patch); fileDropFixture.drop(kind); }", [patch, kind])
        await expect(status).to_have_attribute("data-reason", reason)
        await expect(row).to_have_count(0)

    await evaluate('fileDropFixture.update({route: "direct"}); fileDropFixture.drop("large")')
    await expect(row.get_by_role("progressbar")).to_have_attribute("max", "52428801")
    await expect(approve).to_have_accessible_name(approval)
    await width()
    await approve.evaluate("button => button.click()")
    require(await evaluate("fileDropFixture.reads() === 0"), "read before trusted approval")
    await clear.click()
    await evaluate("fileDropFixture.replay()")
    await expect(status).to_have_attribute("data-reason", "foreign")

    await evaluate("fileDropFixture.drop(); fileDropFixture.hold()")
    await approve.click()
    await expect(row.get_by_role("progressbar")).to_have_attribute("value", "262144")
    await expect(panel.get_by_test_id("browser-drop-row-1")).to_have_attribute("data-state", "pending")
    await width()
    await evaluate("""fileDropFixture.update({sessionEpoch: null});
      fileDropFixture.update({sessionEpoch: "fixture-2"}); fileDropFixture.release()""")
    await expect(row).to_have_count(0)
    require(await evaluate("fileDropFixture.empty() && fileDropFixture.reads() === 2"), "revoked slice was retained")
    await evaluate("fileDropFixture.replay()")
    await expect(status).to_have_attribute("data-reason", "foreign")

    await evaluate("fileDropFixture.drop(); fileDropFixture.fail()")
    await approve.click()
    await expect(row).to_have_attribute("data-state", "failed")
    await expect(approve).to_have_accessible_name(retry)
    await approve.click()
    await expect(row).to_have_attribute("data-state", "complete")
    await expect(row).to_contain_text(staged)
    await expect(row.get_by_role("progressbar")).to_have_attribute("value", "262151")
    require(await evaluate("fileDropFixture.exact()"), "local sink bytes differ")
    require(await evaluate("""fileDropFixture.audit().every(e => Object.keys(e).sort().join() === 'count,event')
      && !JSON.stringify(fileDropFixture.audit()).includes('synthetic-private-')"""), "audit exposed private data")
    require("synthetic-private-" not in await panel.inner_text(), "DOM exposed private content")
    await width()
    await evaluate("fileDropFixture.update({sessionEpoch: null})")
    await expect(row).to_have_count(0)
    await expect(status).to_have_attribute("data-reason", "disconnected")
    require(await evaluate("fileDropFixture.empty() && !fixtureViolations.length"), "cleanup or CSP violation")
    require(not errors, ", ".join(errors))


async def run():
    with TemporaryDirectory(prefix="rete-file-drop-queue-") as directory:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": directory, "TMPDIR": directory}
        proc = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE, directory,
            env=env, cwd=CLIENT, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        try:
            bundle, stderr = await asyncio.wait_for(proc.communicate(), 30)
            if proc.returncode or not bundle:
                raise RuntimeError(stderr.decode(errors="replace") or "Fixture bundle missing")
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, timeout=WAIT, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"])
            try:
                for lang in COPY:
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 800}, locale=lang, offline=True,
                        service_workers="block", accept_downloads=False)
                    try:
                        await asyncio.wait_for(exercise(context, json.loads(bundle), lang), 45)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-547 generated browser files and local queue, EN/KO at 320px")
