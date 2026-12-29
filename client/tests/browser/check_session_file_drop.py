"""Exercise the real App with generated Files and isolated include/exclude bundles."""
import asyncio
import base64
import json
import mimetypes
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://localhost"
WAIT = 5_000
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; font-src 'self' data:; connect-src 'none'; form-action 'none'")
BUILD = """
import { buildSessionFileDrop } from "./tests/session-file-drop-build.test.ts";
const outputs = await buildSessionFileDrop(process.argv[1] === "1", process.argv[2]);
process.stdout.write(JSON.stringify(outputs.map(item => [
  item.fileName, Buffer.from(item.type === "chunk" ? item.code : item.source).toString("base64"),
])));
"""
COPY = {
    "en": ("Browser file drop", "Staged in local test queue"),
    "ko": ("브라우저 파일 드롭", "로컬 테스트 대기열에 보관됨"),
}


async def bundle(included, cache, env):
    proc = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUILD, str(int(included)), cache,
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout, stderr = await asyncio.wait_for(proc.communicate(), 60)
        if proc.returncode or not stdout:
            raise RuntimeError(stderr.decode(errors="replace") or "Fixture bundle missing")
    finally:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
    return {name: base64.b64decode(contents) for name, contents in json.loads(stdout)}


async def wait_for_eval(page, predicate, action):
    async def poll():
        while not await page.evaluate(predicate):
            await asyncio.sleep(0.05)
    try:
        await asyncio.wait_for(poll(), timeout=WAIT / 1000)
    except asyncio.TimeoutError as error:
        raise AssertionError(f"{action}: timed out waiting for {predicate}") from error


async def exercise(context, assets, lang, included):
    errors = []
    styles = "".join(f'<link rel="stylesheet" href="/{name}">' for name in assets if name.endswith(".css"))
    html = (f'<!doctype html><html lang="{lang}"><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">{styles}'
            '<link rel="icon" href="data:,"><div id="root"></div>'
            '<script type="module" src="/fixture.js"></script></html>')

    async def serve(route):
        url = route.request.url
        name = url.removeprefix(f"{ORIGIN}/")
        if route.request.method != "GET" or not url.startswith(f"{ORIGIN}/") or (name and name not in assets):
            errors.append(f"Unexpected request {url}")
            await route.abort()
            return
        mime = "text/javascript" if name.endswith(".js") else mimetypes.guess_type(name)[0]
        await route.fulfill(body=assets[name] if name else html, content_type=(mime or "application/octet-stream")
                            if name else "text/html", headers={"Content-Security-Policy": CSP})

    async def reject_socket(ws):
        errors.append("Unexpected WebSocket")
        await ws.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(WAIT)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("download", lambda _: errors.append("Unexpected download"))
    page.on("console", lambda msg: errors.append(msg.text)
            if msg.type == "error" or "synthetic-private-" in msg.text else None)
    await page.add_init_script("""
      window.fixtureViolations = [];
      addEventListener("securitypolicyviolation", event => fixtureViolations.push(event.violatedDirective));
    """)
    await page.goto(f"{ORIGIN}/")
    canvas = page.locator(".app .session-view .canvas-host .remote-screen")
    await expect(canvas).to_be_visible()
    panel = page.get_by_test_id("browser-file-drop")
    await expect(panel).to_have_count(0)
    assert await page.evaluate("""origin => location.origin === origin && isSecureContext
        && !navigator.onLine && sessionDropFixture.lookups() === 0""", ORIGIN)
    await page.evaluate("() => sessionDropFixture.render(true)")
    if not included:
        await expect(canvas).to_be_visible()
        await expect(panel).to_have_count(0)
        assert await page.evaluate("() => sessionDropFixture.lookups() === 0 && sessionDropFixture.subscribers() === 0")
        assert await page.evaluate("() => fixtureViolations.length === 0")
        assert not errors, errors
        return

    title, staged = COPY[lang]
    await expect(panel).to_have_accessible_name(title)
    await expect(panel).to_have_attribute("lang", lang)
    row = panel.get_by_test_id("browser-drop-row-0")
    approve = panel.get_by_test_id("browser-drop-approve")
    status = panel.get_by_test_id("browser-drop-status")
    await page.evaluate("() => sessionDropFixture.allow({}, 6)")
    await expect(panel).to_have_count(0)
    await page.evaluate("() => sessionDropFixture.allow()")
    await expect(panel).to_be_visible()

    for patch, size, reason in [
        ({"enabled": False}, 7, "disabled"),
        ({"direction": "download"}, 7, "direction"),
        ({"filePolicy": "downloadOnly"}, 7, "policy"),
        ({"negotiated": {"independent": False, "clipboard": True}}, 7, "unsupported"),
        ({"route": "relay"}, 50 * 1024 * 1024 + 1, "relayLimit"),
    ]:
        assert await page.evaluate("([patch, size]) => { sessionDropFixture.allow(patch); "
                                   "return sessionDropFixture.drop(size); }", [patch, size])
        await expect(status).to_have_attribute("data-reason", reason)
        await expect(row).to_have_count(0)

    await page.evaluate("() => { sessionDropFixture.allow(); sessionDropFixture.drop(7); }")
    await expect(row).to_have_attribute("data-state", "ready")
    assert await panel.evaluate("""panel => {
      const width = document.documentElement.clientWidth;
      return width === 320 && document.documentElement.scrollWidth === width
        && getComputedStyle(panel).getPropertyValue("--klic-component-block-color-text").trim() !== ""
        && [panel, ...panel.querySelectorAll("li, button, progress")].every(el => {
          const box = el.getBoundingClientRect();
          return box.left >= 0 && box.right <= width;
        });
    }"""), "320px KLIC layout"
    await approve.evaluate("button => button.click()")
    assert await page.evaluate("() => sessionDropFixture.reads() === 0")
    await approve.click()
    await expect(row).to_have_attribute("data-state", "complete")
    await expect(row).to_contain_text(staged)
    assert "synthetic-private-" not in await panel.inner_text()

    for action in ("revoke", "policy", "direction", "negotiation", "route", "grant", "view", "hidden",
                   "document", "view-only", "closed", "epoch", "transport", "replace", "unmount"):
        await page.evaluate("() => { sessionDropFixture.drop(); sessionDropFixture.hold(); }")
        await approve.click()
        await wait_for_eval(page, "() => sessionDropFixture.held()", action)
        await expect(row.get_by_role("progressbar")).to_have_attribute("value", "262144")
        await page.evaluate("action => sessionDropFixture.interrupt(action)", action)
        await wait_for_eval(page, "() => sessionDropFixture.scrubbed()", action)
        await expect(row).to_have_count(0)
        if action in ("closed", "epoch", "transport", "replace", "unmount"):
            await expect(panel).to_have_count(0)
            if action != "unmount":
                await page.evaluate("() => sessionDropFixture.reconnect()")
                await expect(panel).to_be_visible()
        if action != "unmount":
            await page.evaluate("() => sessionDropFixture.replay()")
            await expect(status).to_have_attribute("data-reason", "foreign")

    assert await page.evaluate("() => sessionDropFixture.subscribers() === 0 && !fixtureViolations.length")
    assert not errors, errors

async def run():
    with TemporaryDirectory(prefix="rete-session-file-drop-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache, "TMPDIR": cache}
        bundles = {enabled: await bundle(enabled, cache, env) for enabled in (False, True)}
        icon = (CLIENT / "public" / "icon.svg").read_bytes()
        for assets in bundles.values():
            assets["icon.svg"] = icon
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=WAIT,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for enabled, assets in bundles.items():
                    for lang in COPY:
                        context = await browser.new_context(
                            viewport={"width": 320, "height": 800}, locale=lang, offline=True,
                            service_workers="block", accept_downloads=False,
                        )
                        try:
                            await asyncio.wait_for(exercise(context, assets, lang, enabled), 60)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-586 real App, synthetic file drop with EN/KO and both build flags")
