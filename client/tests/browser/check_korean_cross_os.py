"""Capture fixed synthetic RemoteInput text in real Chrome using local assets."""

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True

from check_korean_cross_surface import (CLIENT_ROOT, LOCAL_VITE, PORT_PREFIX,
                                       STEP_TIMEOUT_MS, isolate, stop_vite)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "fixtures"))
from receive_hangul import validate_trace


async def capture(page):
    cdp = await page.context.new_cdp_session(page)
    cases = await page.evaluate("""async () => {
        window.fixture = await import('./tests/browser/korean-cross-os.js');
        await window.fixture.setup();
        return window.fixture.cases;
    }""")
    await page.evaluate("() => window.fixture.drain([])")
    trace = {"synthetic": True, "deviceTest": False, "cases": []}
    for name, steps in cases:
        texts = []
        for index, (action, value, expected) in enumerate(steps, 1):
            if action == "compose":
                await cdp.send("Input.imeSetComposition", {
                    "text": value, "selectionStart": len(value), "selectionEnd": len(value),
                })
            elif action == "commit":
                await cdp.send("Input.insertText", {"text": value})
            elif action == "dispatch":
                await page.evaluate("(ops) => window.fixture.dispatch(ops)", value)
            elif action == "interactive":
                await page.evaluate("(active) => window.fixture.setInteractive(active)", value)
            elif action == "language":
                for event in ("rawKeyDown", "keyUp"):
                    await cdp.send("Input.dispatchKeyEvent", {
                        "type": event, "key": "HangulMode", "code": "Lang1",
                    })
            else:
                raise ValueError("Unknown synthetic operation")
            try:
                texts.extend(await page.evaluate(
                    "(expected) => window.fixture.drain(expected)", expected))
            except Exception as error:
                raise AssertionError(f"{name} step {index} ({action}): output mismatch") from error
        trace["cases"].append({"name": name, "texts": texts})
    await page.evaluate("() => window.fixture.drain([])")
    validate_trace(trace)
    return trace


async def run():
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-korean-cross-os-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache}
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", LOCAL_VITE, cache,
            cwd=CLIENT_ROOT, env=env, stdout=asyncio.subprocess.PIPE)
        try:
            line = await asyncio.wait_for(process.stdout.readline(), timeout=20)
            if not line.startswith(PORT_PREFIX):
                raise RuntimeError("Vite did not report its listening port")
            origin = f"http://127.0.0.1:{int(line[len(PORT_PREFIX):])}"
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, timeout=STEP_TIMEOUT_MS, env=env,
                    args=["--no-proxy-server", "--disable-background-networking",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
                try:
                    context = await browser.new_context(service_workers="block")
                    try:
                        context.set_default_timeout(STEP_TIMEOUT_MS)
                        await isolate(context, origin)
                        page = await context.new_page()
                        await page.goto(origin + "/")
                        try:
                            return await capture(page)
                        finally:
                            await page.evaluate("() => window.fixture?.dispose()")
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", action="store_true", help="opt in to fixed Chrome capture")
    if not parser.parse_args().synthetic:
        parser.error("--synthetic is required")
    trace = asyncio.run(asyncio.wait_for(run(), timeout=60))
    print(json.dumps(trace, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
