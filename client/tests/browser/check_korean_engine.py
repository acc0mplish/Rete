"""Replay a checked libhangul trace through RemoteInput in offline macOS Chrome."""

import argparse
import asyncio
import json
import os
import runpy
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True

from check_korean_cross_surface import (CLIENT_ROOT, LOCAL_VITE, PORT_PREFIX,
                                       STEP_TIMEOUT_MS, isolate, stop_vite)

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures"


async def capture(page, source, engine):
    cdp = await page.context.new_cdp_session(page)

    async def drain(texts=(), updates=(), ends=()):
        return await page.evaluate(
            "(args) => window.fixture.drain(...args)", [list(texts), list(updates), list(ends)])

    await drain()
    cases = []
    composing = False
    for case in source["cases"]:
        rows = []
        for index, (action, preedit, commit) in enumerate(case["steps"], 1):
            try:
                observed_commit = ""
                if commit:
                    # When 닭 splits, Chrome confirms 달 as a replacement candidate.
                    await cdp.send("Input.insertText", {"text": commit})
                    composition = [commit] if composing else []
                    result = await drain([commit], composition, composition)
                    observed_commit = result["texts"][0]
                    composing = False
                if action in ("english", "korean"):
                    for event in ("rawKeyDown", "keyUp"):
                        await cdp.send("Input.dispatchKeyEvent", {
                            "type": event, "key": "HangulMode", "code": "Lang1",
                        })
                    await drain()
                observed_preedit = ""
                if preedit or action == "cancel":
                    await cdp.send("Input.imeSetComposition", {
                        "text": preedit, "selectionStart": len(preedit),
                        "selectionEnd": len(preedit),
                    })
                    result = await drain(updates=[preedit], ends=[""] if action == "cancel" else [])
                    observed_preedit = result["updates"][0]
                    composing = bool(observed_preedit)
                rows.append([action, observed_preedit, observed_commit])
            except Exception as error:
                raise AssertionError(f"{case['name']} step {index} ({action})") from error
        if composing:
            raise AssertionError(f"{case['name']}: composition survived the case boundary")
        cases.append({"name": case["name"], "steps": rows})
    await drain()
    trace = engine["trace_for"]("chrome", cases)
    if trace != engine["expected_trace"]("chrome"):
        raise AssertionError("Chrome trace differs from the fixed oracle")
    return trace


async def run(source, engine):
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-korean-engine-") as cache:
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
                            await page.evaluate("""async () => {
                                window.fixture = await import('./tests/browser/korean-engine.js');
                                await window.fixture.setup();
                            }""")
                            return await capture(page, source, engine)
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
    parser.add_argument("--synthetic", required=True, action="store_true")
    parser.parse_args()
    if sys.platform != "darwin":
        parser.error("Chrome capture requires macOS")
    sys.path.insert(0, str(FIXTURES))
    engine = runpy.run_path(str(FIXTURES / "korean-engine.py"))
    try:
        source = engine["read_trace"](sys.stdin.buffer, "libhangul")
    except (ValueError, RecursionError):
        parser.error("Invalid fixed libhangul trace")
    for name in tuple(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    trace = asyncio.run(asyncio.wait_for(run(source, engine), timeout=60))
    print(json.dumps(trace, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
