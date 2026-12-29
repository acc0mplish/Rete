"""Run the synthetic stream fixture in real Chrome with offline assets."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://peripheral-stream.invalid"
ENTRY = "/tests/browser/peripheral-stream.js"
MODULES = (
    "/src/lib/peripheral-consent.ts",
    "/src/lib/peripheral-occupancy.ts",
    "/src/lib/peripheral-stream.ts",
)
PAGE = (
    '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">'
    f'<output id="result"></output><script type="module" src="{ENTRY}"></script>'
)
HEADERS = {
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; img-src data:; connect-src 'none'",
    "Permissions-Policy": "camera=(), microphone=(), display-capture=(), usb=()",
}
STRIP_TYPES = """
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
process.stdout.write(stripTypeScriptTypes(readFileSync(process.argv[1], "utf8")));
"""


async def strip_types(path, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", STRIP_TYPES, str(path),
        env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 10)
        if process.returncode != 0 or not output:
            raise RuntimeError(f"Type stripping failed for {path.name}")
        return output
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def exercise(browser, assets):
    context = await browser.new_context(service_workers="block", offline=True)
    failures = []

    async def route_asset(route):
        entry = assets.get(route.request.url) if route.request.method == "GET" else None
        if entry is None:
            failures.append(f"Unexpected request: {route.request.url}")
            await route.abort()
        else:
            content_type, body = entry
            await route.fulfill(content_type=content_type, body=body, headers=HEADERS)

    async def reject_socket(socket):
        failures.append(f"Unexpected WebSocket: {socket.url}")
        await socket.close()

    try:
        await context.route("**/*", route_asset)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: failures.append(str(error)))
        page.on("console", lambda message: failures.append(message.text) if message.type == "error" else None)
        await page.goto(ORIGIN + "/", timeout=10_000)
        result = page.locator("#result[data-state]")
        await result.wait_for(state="attached", timeout=10_000)
        state = await result.get_attribute("data-state")
        if state != "pass" or failures or await context.cookies():
            raise RuntimeError(f"Unexpected browser result: {state}, {await result.text_content()}, {failures}")
    finally:
        await context.close()


async def main():
    with TemporaryDirectory(prefix="rete-peripheral-stream-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        assets = {
            ORIGIN + "/": ("text/html", PAGE),
            ORIGIN + ENTRY: ("text/javascript", (CLIENT / ENTRY[1:]).read_bytes()),
        }
        for module in MODULES:
            source = await strip_types(CLIENT / module[1:], environment)
            assets[ORIGIN + module] = ("text/javascript", source)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                await exercise(browser, assets)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
    print("PASS: synthetic peripheral bytes, gate, detach, audit and offline Chrome")
