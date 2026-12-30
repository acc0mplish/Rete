"""Replay a validated PRD-670 IBus trace in isolated macOS Chrome."""

import argparse
import asyncio
import json
import os
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True

from check_korean_cross_surface import (CLIENT_ROOT, LOCAL_VITE, PORT_PREFIX,
                                       STEP_TIMEOUT_MS, isolate, stop_vite)

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


async def replay(page, source):
    cdp = await page.context.new_cdp_session(page)

    async def drain(texts=(), updates=(), ends=()):
        return await page.evaluate("args => window.fixture.drain(...args)",
                                   [list(texts), list(updates), list(ends)])

    async def compose(text):
        await cdp.send("Input.imeSetComposition", {
            "text": text, "selectionStart": len(text), "selectionEnd": len(text),
        })

    await drain()
    cases = []
    for case in source["cases"]:
        preedit = []
        for text in case["preedit"]:
            await compose(text)
            preedit.extend((await drain(updates=[text]))["updates"])
        if case["action"] == "select":
            selected = case["commits"][0]
            await cdp.send("Input.insertText", {"text": selected})
            result = await drain([selected], [selected], [selected])
        else:
            await compose("")
            result = await drain(updates=[""], ends=[""])
        cases.append({**case, "preedit": preedit, "commits": result["texts"]})
    await drain()
    return {**source, "stage": "chrome", "cases": cases}


async def run(source):
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-korean-ibus-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache}
        vite = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", LOCAL_VITE, cache,
            cwd=CLIENT_ROOT, env=env, stdout=asyncio.subprocess.PIPE)
        try:
            line = await asyncio.wait_for(vite.stdout.readline(), timeout=20)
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
                            await page.evaluate("""async () => {
                                window.fixture = await import('./tests/browser/korean-ibus.js');
                                await window.fixture.setup();
                            }""")
                            return await replay(page, source)
                        finally:
                            await page.evaluate("() => window.fixture?.dispose()")
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            await stop_vite(vite)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--synthetic", required=True, action="store_true")
    parser.parse_args()
    if sys.platform != "darwin":
        parser.error("Chrome replay requires macOS")
    sys.path.insert(0, str(FIXTURES))
    fixture = runpy.run_path(str(FIXTURES / "korean-ibus.py"))
    try:
        source = fixture["read_trace"](sys.stdin.buffer, "ibus")
    except (ValueError, RecursionError) as error:
        parser.error(str(error))
    for name in tuple(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    trace = asyncio.run(asyncio.wait_for(run(source), timeout=60))
    if trace != {**source, "stage": "chrome"}:
        raise ValueError("Chrome observations differ from the fixed IBus trace")
    print(json.dumps(trace, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
