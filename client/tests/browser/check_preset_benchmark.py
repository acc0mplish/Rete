"""Run with local Playwright, Chrome, Vite dependencies, and prepared RIV assets.

From this directory: python3 check_preset_benchmark.py [--repeat]
"""

import argparse
import asyncio
import json
import os
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

sys.dont_write_bytecode = True

from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, stop_vite, vite_origin
from check_viewer_fit import LOCAL_VITE

# Avoid Vite bundling its config into node_modules/.vite-temp.
VITE_SCRIPT = LOCAL_VITE.replace("await createServer({", "await createServer({ configLoader: 'runner',")


async def measure(browser, origin, repeat=False):
    context = await browser.new_context(
        viewport={"width": 1024, "height": 600}, service_workers="block",
    )
    blocked = []

    async def route_http(route):
        url = urlsplit(route.request.url)
        if f"{url.scheme}://{url.netloc}" != origin or url.path == "/ws":
            blocked.append("off-fixture HTTP request")
            await route.abort()
        elif url.path == "/" and route.request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body="<!doctype html><meta charset=utf-8><body></body>",
            )
        else:
            response = await route.fetch(max_redirects=0, timeout=STEP_TIMEOUT_MS)
            try:
                if 300 <= response.status < 400:
                    blocked.append("redirect from fixture")
                    await route.abort()
                else:
                    await route.fulfill(response=response)
            finally:
                await response.dispose()

    async def block_socket(socket):
        blocked.append("WebSocket attempt")
        await socket.close()

    try:
        await context.route("**/*", route_http)
        await context.route_web_socket("**/*", block_socket)
        page = await context.new_page()
        await page.goto(origin, timeout=STEP_TIMEOUT_MS)
        result = await page.evaluate("""async (repeat) => {
            const fixture = await import('/tests/browser/preset-benchmark.js');
            if (!repeat) return fixture.runBenchmark();
            await fixture.runBenchmark();
            const runs = [];
            for (let offset = 0; offset < 3; offset++) {
                runs.push(await fixture.runBenchmark(offset));
            }
            const firstPresets = new Set(runs.map(({ results }) => results[0].preset));
            if (firstPresets.size !== 3) throw new Error("Repeat runs must start with distinct presets");
            return { runs };
        }""", repeat)
        if blocked:
            raise RuntimeError(f"Unexpected fixture traffic: {blocked}")
        return result
    finally:
        await context.close()


async def run(repeat=False):
    if repeat:
        async with asyncio.timeout(135):
            return await run_fixture(repeat)
    return await run_fixture(repeat)


async def run_fixture(repeat):
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-preset-benchmark-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SCRIPT, cache,
            cwd=CLIENT_ROOT, env={"PATH": os.environ.get("PATH", os.defpath), "HOME": cache},
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            # Leave time to shut down Vite within the overall repeat deadline.
            async with asyncio.timeout(125 if repeat else 60):
                origin = await asyncio.wait_for(vite_origin(process), timeout=15)
                async with async_playwright() as playwright:
                    browser = await playwright.chromium.launch(
                        channel="chrome", headless=True, timeout=STEP_TIMEOUT_MS,
                        args=["--no-proxy-server", "--disable-background-networking",
                              "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                    )
                    try:
                        return await measure(browser, origin, repeat)
                    finally:
                        await browser.close()
        finally:
            await stop_vite(process)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repeat", action="store_true", help="Discard one warmup and report three rotated runs")
    args = parser.parse_args()
    print(json.dumps(asyncio.run(run(args.repeat)), allow_nan=False))
