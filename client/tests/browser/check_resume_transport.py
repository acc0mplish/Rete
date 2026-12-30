"""Use real MessagePorts and SessionOverlay with synthetic view state in local Chrome."""

import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from check_recovery_overlay import SERVER as OVERLAY_SERVER
from check_recovery_overlay import TIMEOUT_MS

SERVER = OVERLAY_SERVER.replace(
    'input: "tests/browser/recovery-overlay.js"',
    'input: "tests/browser/resume-transport.js"',
).replace(
    '  oxc:',
    '  define: { "import.meta.env.VITE_RETE_RECOVERY_SYNTHETIC": \'"1"\' },\n  oxc:',
).replace(
    'codeSplitting: false, entryFileNames: "fixture.js"',
    '''codeSplitting: true, entryFileNames: "fixture.js",
        chunkFileNames: (chunk) => chunk.isDynamicEntry ? "recovery.js" : "recovery-shared.js"''',
).replace(
    'const assets = ["/fixture.js",',
    '''const entry = result.output.find((item) => item.type === "chunk" && item.isEntry);
const recovery = result.output.find((item) => item.fileName === "recovery.js");
if (entry?.dynamicImports.join() !== "recovery.js" ||
    !recovery?.isDynamicEntry || recovery.dynamicImports.length ||
    !recovery.facadeModuleId?.endsWith("/src/lib/recovery-transport.ts")) {
  throw new Error("Unexpected resume fixture import graph");
}
const assets = ["/recovery.js", "/fixture.js",''',
).replace(
    'if (files.size !== assets.length',
    'if (files.has("/recovery-shared.js")) assets.push("/recovery-shared.js");\nif (files.size !== assets.length',
).replace(
    '"/": "text/html", "/fixture.js": "text/javascript",',
    '"/": "text/html", "/fixture.js": "text/javascript", "/recovery.js": "text/javascript",\n'
    '  ...(files.has("/recovery-shared.js") ? { "/recovery-shared.js": "text/javascript" } : {}),',
)


async def exercise(context, origin, expect):
    failure = asyncio.get_running_loop().create_future()
    allowed = {origin + path for path in (
        "/", "/fixture.js", "/recovery.js", "/recovery-shared.js", "/fixture.css", "/fixture.webp", "/favicon.svg",
    )}

    def report(message):
        if not failure.done():
            failure.set_result(message)

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            report(f"Unexpected browser request: {route.request.method} {route.request.url}")
            await route.abort()

    async def reject_socket(socket):
        report("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: report(f"pageerror: {error.stack or error}"))
    page.on("response", lambda response: report(f"HTTP {response.status}: {response.url}")
            if response.status >= 400 else None)
    page.on("requestfailed", lambda request: report(f"Request failed: {request.url}: {request.failure}"))
    await page.add_init_script("""window.violations = 0;
        addEventListener("securitypolicyviolation", () => window.violations++);""")
    checks = asyncio.create_task(check_recovery(page, origin, expect))
    try:
        await asyncio.wait((checks, failure), return_when=asyncio.FIRST_COMPLETED)
        if failure.done():
            raise AssertionError(failure.result())
        await checks
    finally:
        failure.cancel()
        checks.cancel()
        await asyncio.gather(checks, return_exceptions=True)


async def check_recovery(page, origin, expect):
    await page.goto(origin + "/")
    panel = page.locator(".recovery-status")
    overlay = page.locator(".stage-overlay")
    status = panel.get_by_role("status")
    restore = panel.get_by_role("button", name="Restore view", exact=True)
    reconnect = overlay.get_by_role("button", name="Reconnect", exact=True)
    saved = {"monitor": "secondary", "scale": 1.25, "scrollX": 32, "scrollY": 64}

    async def call(method, *args):
        return await page.evaluate("([name, args]) => resumeFixture.call(name, ...args)", [method, args])

    async def wait_field(field, value, timeout=TIMEOUT_MS):
        matches = """({field, value}) => !!window.resumeFixture &&
            (field === null || window.resumeFixture.call('inspect')[field] === value)"""
        async with asyncio.timeout(timeout / 1000):
            while not await page.evaluate(matches, {"field": field, "value": value}):
                await asyncio.sleep(0.025)

    await wait_field(None, None)
    for outcome in ("accepted", "revoked", "replaced", "wrong_binding", "denied", "closed", "timeout"):
        await page.evaluate("() => window.resumeFixture.reset()")
        assert (await call("inspect"))["view"] == saved
        await call("drop")
        await expect(restore).to_be_visible()
        assert (await call("inspect"))["view"] is None
        await reconnect.press("Enter")
        await restore.evaluate("button => button.click()")
        assert (await call("inspect"))["state"]["phase"] == "waiting"
        assert (await call("inspect"))["opens"] == 0
        await restore.press("Enter")
        assert (await call("inspect"))["opens"] == 0
        await reconnect.press("Enter")
        await wait_field("requests", 1)
        await expect(status).to_contain_text("Waiting for a verified connection")
        assert (await call("inspect"))["view"] is None
        if outcome == "accepted":
            await call("ready")
            await wait_field("restores", 1)
            await expect(overlay).to_have_count(0)
            result = await call("inspect")
            assert result["view"] == saved and result["verifies"] == result["received"] == 1, result
            continue
        if outcome == "revoked":
            await call("revokeWithReplyQueued")
            await expect(status).to_contain_text("approval was withdrawn")
        elif outcome == "replaced":
            await call("update", {"session": "replacement"})
            await expect(status).to_contain_text("session changed")
        elif outcome == "wrong_binding":
            await call("replaceBinding")
            await call("ready")
            await expect(status).to_contain_text("target device changed")
        elif outcome == "denied":
            await call("deny")
            await call("ready")
            await expect(status).to_contain_text("could not be restored")
        elif outcome == "closed":
            await overlay.get_by_role("button", name="Close", exact=True).press("Enter")
            await expect(overlay).to_have_count(0)
        else:
            await call("mount", False)
            await expect(overlay).to_have_count(0)
            # Observe timer-driven close and inspect its state before remounting.
            await wait_field("closed", 1, timeout=18_000)
            result = await call("inspect")
            assert result["state"] == {"phase": "blocked", "reason": "expired"}, result
            assert result["elapsed"] >= 14_950, result
            await call("mount", True)
            await expect(status).to_contain_text("window expired")
        await wait_field("closed", 1)
        await call("ready")
        await asyncio.sleep(0.1)  # Allow a late frame to reach any candidate left open.
        result = await call("inspect")
        assert result["view"] is None and result["restores"] == 0, result
        assert result["received"] == result["verifies"] == int(outcome in ("wrong_binding", "denied")), result
        assert result["closed"] == result["requests"] == result["opens"] == 1, result
    assert await page.evaluate("() => localStorage.length === 0 && sessionStorage.length === 0 && !window.violations")


async def run():
    from playwright.async_api import async_playwright, expect

    with TemporaryDirectory(prefix="rete-resume-transport-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", SERVER, cache, cwd=Path(__file__).resolve().parents[2],
            env={"PATH": os.environ.get("PATH", os.defpath), "HOME": cache}, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=20))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                )
                try:
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 740}, service_workers="block",
                    )
                    await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}", expect), 75)
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                process.terminate()
            try:
                await asyncio.wait_for(process.wait(), timeout=5)
            except TimeoutError:
                process.kill()
                await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: local MessagePort reconnect, synthetic view restore and timeout teardown")
