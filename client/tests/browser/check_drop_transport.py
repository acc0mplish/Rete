"""Exercise the generated transport drop fixture over routed private loopback."""
import asyncio
import base64
import json
import mimetypes
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import unquote, urlsplit

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://localhost"
WAIT = 5_000
# 'wasm-unsafe-eval' is scoped to locally served, allowlisted Wasm only; connect-src 'self'
# lets the fixture load /assets/riv_web-*.wasm while external requests remain blocked.
CSP = ("default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; "
       "img-src 'self' data:; font-src 'self' data:; connect-src 'self'; form-action 'none'")
BUILD = """
import { buildSessionFileDrop } from "./tests/session-file-drop-build.test.ts";
const outputs = await buildSessionFileDrop(true, process.argv[1], true);
process.stdout.write(JSON.stringify(outputs.map(item => [
  item.fileName, Buffer.from(item.type === "chunk" ? item.code : item.source).toString("base64"),
])));
"""


async def bundle(cache, env):
    proc = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUILD, cache,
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
    assets = {name: base64.b64decode(contents) for name, contents in json.loads(stdout)}
    if "fixture.js" not in assets:
        raise RuntimeError("Fixture bundle has no fixture.js")
    return assets


async def exercise(context, assets, retry):
    errors = []
    styles = "".join(f'<link rel="stylesheet" href="/{name}">' for name in assets if name.endswith(".css"))
    html = (f'<!doctype html><html lang="en"><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width, initial-scale=1">{styles}'
            '<link rel="icon" href="data:,"><div id="root"></div>'
            '<script type="module" src="/fixture.js"></script></html>')

    async def serve(route):
        request = route.request
        parts = urlsplit(request.url)
        name = unquote(parts.path[1:]) if parts.path.startswith("/") else None
        if (request.method != "GET" or parts.scheme != "http" or parts.netloc != "localhost"
                or name is None or ".." in name or (name and name not in assets)):
            errors.append(f"Unexpected request {request.method} {request.url}")
            await route.abort()
            return
        mime = "text/javascript" if name.endswith((".js", ".mjs")) else mimetypes.guess_type(name)[0]
        await route.fulfill(
            body=assets[name] if name else html, content_type=(mime or "application/octet-stream")
            if name else "text/html", headers={"Content-Security-Policy": CSP},
        )

    async def reject_socket(ws):
        errors.append(f"Unexpected WebSocket {ws.url}")
        await ws.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.set_default_timeout(WAIT)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("download", lambda _: errors.append("Unexpected download"))
    await page.add_init_script("""
      window.fixtureViolations = [];
      addEventListener("securitypolicyviolation", event => fixtureViolations.push({
        directive: event.violatedDirective,
        effectiveDirective: event.effectiveDirective,
        blockedURI: event.blockedURI,
      }));
    """)
    await page.goto(f"{ORIGIN}/")
    await page.wait_for_function("""() => ['allow', 'drop', 'read', 'rotate']
        .every(name => typeof window[name] === 'function')
        && Number.isFinite(window.reads) && Number.isFinite(window.calls)""")
    assert await page.evaluate("""origin => location.origin === origin && isSecureContext
        && !navigator.onLine && window.reads === 0 && window.calls === 0""", ORIGIN)

    panel = page.get_by_test_id("browser-file-drop")
    await expect(panel).to_have_count(0)
    await page.evaluate("() => window.allow(true)")
    await expect(panel).to_be_visible()
    await page.evaluate("() => window.drop()")
    row = page.get_by_test_id("browser-drop-row-0")
    await expect(row).to_have_attribute("data-state", "ready")
    assert await page.evaluate("() => window.reads === 0 && window.calls === 0")

    await page.get_by_test_id("browser-drop-approve").click()
    await expect(row).to_have_attribute("data-state", "complete")
    assert await page.evaluate("() => window.reads === 1 && window.calls === 0")

    assert await page.evaluate("flag => { window.fail = flag; return window.fail === flag; }", retry)
    await page.get_by_test_id("session-drop-send-button").click()
    if retry:
        await page.get_by_test_id("session-drop-send-retry").click()
    await expect(page.get_by_test_id("session-drop-send")).to_have_attribute("data-state", "sent")
    assert await page.evaluate("() => window.calls") == 1 + int(retry)
    assert bytes(await page.evaluate("() => window.read()")) == b"rete"

    await page.evaluate("() => window.rotate()" if retry else "() => window.allow(false)")
    await expect(panel).to_have_count(0)
    assert await page.evaluate("() => window.read().then(() => false, () => true)")
    violations = await page.evaluate("() => fixtureViolations")
    assert not violations, f"CSP violations: {violations}"
    assert not errors, errors
    print(f"PASS browser drop transport consent, staging, link, exact bytes, "
          f"stale handle blocked, retry={retry}", flush=True)


async def run():
    with TemporaryDirectory(prefix="rete-drop-transport-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache, "TMPDIR": cache}
        assets = await bundle(cache, env)
        assets['icon.svg'] = (CLIENT / 'public' / 'icon.svg').read_bytes()
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=WAIT,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--host-resolver-rules=MAP * ~NOTFOUND", "--no-proxy-server",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for retry in (False, True):
                    context = await browser.new_context(
                        viewport={"width": 1200, "height": 820}, locale="en", offline=True,
                        service_workers="block", accept_downloads=False,
                    )
                    try:
                        await asyncio.wait_for(exercise(context, assets, retry), 60)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: generated drop transport fixture with direct send and retry/revocation", flush=True)
