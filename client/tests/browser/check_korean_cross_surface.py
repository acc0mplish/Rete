"""Check #73 Korean composition, 받침, candidates, and screen changes.

Synthetic only: CDP commands and untrusted DOM events in isolated headless Chrome,
distinct from a real keyboard or OS IME test.
"""

import asyncio
import json
import os
import sys
from tempfile import TemporaryDirectory

sys.dont_write_bytecode = True

from check_korean_ime import LOCAL_VITE, isolate
from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, stop_vite

EXPECTED = ["각", "닭", "\u97D3", "확", "봄", "솔", "가", "가", "한", "한", "글", "밤", "한", "한", "한", "한"]
PORT_PREFIX = b"KOREAN_IME_PORT="

SETUP = """async () => {
    document.documentElement.lang = 'ko';
    window.fixture = await import('./tests/browser/korean-cross-surface.js');
    await window.fixture.setup();
    const field = window.fixture.field();
    if (!field.matches('textarea.remote-ime') || field.readOnly ||
        document.activeElement !== field || !document.hasFocus() || document.hidden) {
        throw new Error('LocalIme is not focused and writable');
    }
    window.imeTrace = [];
    window.keyDefaults = [];
    window.clipboardTouches = 0;
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend', 'keydown', 'keyup']) {
        field.addEventListener(type, event => window.imeTrace.push([type,
            event instanceof CompositionEvent ? event.data : [event.key, event.code],
            event.isTrusted]), {capture: true});
    }
    field.closest('.remote-screen').addEventListener('keydown', event =>
        window.keyDefaults.push([event.key, event.code, event.defaultPrevented]));
    try {
        const clipboard = navigator.clipboard;
        if (clipboard) for (const name of ['readText', 'writeText', 'read', 'write']) {
            const original = clipboard[name];
            if (typeof original === 'function') clipboard[name] = (...args) =>
                (window.clipboardTouches++, original.apply(clipboard, args));
        }
    } catch {}
}"""


async def check_page(page):
    cdp = await page.context.new_cdp_session(page)
    commits = []

    async def stage(label, trace=(), texts=(), keys=()):
        actual = await page.evaluate("""() => ({
            trace: window.imeTrace.splice(0), outgoing: window.fixture.drain()})""")
        want = [{"type": "text", "text": text} for text in texts] + list(keys)
        if actual != {"trace": list(trace), "outgoing": want}:
            raise AssertionError(f"{label}: expected {list(trace)!r}, {want!r}; got {actual!r}")
        commits.extend(texts)
    async def update(text, first=False):
        await cdp.send("Input.imeSetComposition", {
            "text": text, "selectionStart": len(text), "selectionEnd": len(text)})
        start = [["compositionstart", "", True]] if first else []
        await stage(f"compose {text!r}", start + [["compositionupdate", text, True]])
    async def commit(text):
        await cdp.send("Input.insertText", {"text": text})
        await stage(f"commit {text!r}",
                    [["compositionupdate", text, True], ["compositionend", text, False]], [text])
    async def language_key(key, code):
        for action in ("rawKeyDown", "keyUp"):
            await cdp.send("Input.dispatchKeyEvent", {"type": action, "key": key, "code": code})
        await stage(key, [["keydown", [key, code], True], ["keyup", [key, code], True]])
        defaults = await page.evaluate("() => window.keyDefaults.splice(0)")
        if defaults != [[key, code, False]]:
            raise AssertionError(f"{key}: browser default prevented: {defaults!r}")
    async def synthetic(label, ops, trace=(), texts=(), keys=()):
        await page.evaluate("(ops) => window.fixture.dispatch(ops)", ops)
        await stage(label, trace, texts, keys)
    await stage("setup")
    await language_key("HangulMode", "Lang1")
    await page.evaluate("() => window.fixture.dispatch([['shortcut', 'c', 'KeyC']])")
    await stage("shortcut", [["keydown", ["c", "KeyC"], False], ["keyup", ["c", "KeyC"], False]],
                keys=[{"type": "key", "code": "KeyC", "down": True},
                      {"type": "key", "code": "KeyC", "down": False}])
    if await page.evaluate("() => window.keyDefaults.splice(0)") != [["c", "KeyC", True]]:
        raise AssertionError("Shortcut was not forwarded as a physical key")

    for updates, text in [(("ㄱ", "가", "각"), "각"), (("ㄷ", "다", "달", "닭"), "닭")]:
        for index, value in enumerate(updates):
            await update(value, first=index == 0)
        await commit(text)

    for index, value in enumerate(("ㅎ", "하", "한")):
        await update(value, first=index == 0)
    await language_key("HanjaMode", "Lang2")
    await commit("\u97D3")

    await synthetic("swapped end before input", [["start"], ["end", "확"], ["input", "확"]],
                    trace=[["compositionstart", "", False], ["compositionend", "확", False]], texts=["확"])
    await synthetic("input before end", [["start"], ["input", "봄"], ["end", "봄"]],
                    trace=[["compositionstart", "", False], ["compositionend", "봄", False]], texts=["봄"])
    await synthetic("double notification",
                    [["start"], ["end", "솔"], ["end", "솔"], ["input", "솔"]],
                    trace=[["compositionstart", "", False], ["compositionend", "솔", False],
                           ["compositionend", "솔", False]], texts=["솔"])
    await synthetic("consecutive identical input", [["input", "가"], ["input", "가"]],
                    texts=["가", "가"])
    for _ in range(2):
        await update("한", first=True)
        await commit("한")

    await synthetic("compose before reset", [["start"]], trace=[["compositionstart", "", False]])
    await page.evaluate("() => window.fixture.reset()")
    await stage("reset during composition")
    await synthetic("delayed events after reset", [["end", "늦"], ["input", "늦"]],
                    trace=[["compositionend", "늦", False]])
    await update("글", first=True)
    await commit("글")

    await synthetic("compose before switch", [["start"]], trace=[["compositionstart", "", False]])
    await page.evaluate("() => window.fixture.setInteractive(false)")
    await stage("interactive off")
    await synthetic("delayed events while inactive", [["end", "잠"], ["input", "잠"]],
                    trace=[["compositionend", "잠", False]])
    await page.evaluate("() => window.fixture.setInteractive(true)")
    await stage("interactive on")
    await update("밤", first=True)
    await commit("밤")

    await update("취", first=True)
    await cdp.send("Input.imeSetComposition", {"text": "", "selectionStart": 0, "selectionEnd": 0})
    await stage("cancel", [["compositionupdate", "", True], ["compositionend", "", False]])
    confirmed = [["compositionstart", "", False], ["compositionend", "한", False]]
    release = [{"type": "releaseAll"}]
    reset_tail = [["reset-refocus"], ["input", "한"]]
    await synthetic("reset discards unsent confirmation",
                    [["start"], ["end", "한"], *reset_tail], trace=confirmed, keys=release)
    await synthetic("reset after delivered confirmation",
                    [["start"], ["end", "한"], ["deliver"], *reset_tail],
                    trace=confirmed, texts=["한"], keys=release)
    await cdp.send("Input.insertText", {"text": "한"})
    await stage("independent repeat after reset", texts=["한"])
    await synthetic("no companion", [["start"], ["end", "한"]], trace=confirmed, texts=["한"])
    await cdp.send("Input.insertText", {"text": "한"})
    await stage("independent native insertion without keydown", texts=["한"])
    await stage("final drain")
    if await page.evaluate("() => window.clipboardTouches") != 0:
        raise AssertionError("Clipboard was touched")
    if commits != EXPECTED:
        raise AssertionError(f"Unexpected committed sequence {commits!r}")
    return commits

async def run():
    from playwright.async_api import async_playwright

    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    with TemporaryDirectory(prefix="rete-korean-cross-") as cache:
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
                            await page.evaluate(SETUP)
                            return await check_page(page)
                        finally:
                            await page.evaluate("() => window.fixture?.dispose()")
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            await stop_vite(process)


if __name__ == "__main__":
    commits = asyncio.run(asyncio.wait_for(run(), timeout=60))
    print(json.dumps({"synthetic": True, "deviceTest": False, "commits": commits},
                     ensure_ascii=True, separators=(",", ":")))
