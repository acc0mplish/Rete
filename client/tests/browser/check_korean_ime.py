"""Check #73 RemoteInput with CDP-simulated Korean IME in isolated Chrome."""

import asyncio
import json
import os
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

sys.dont_write_bytecode = True

from check_monitor_reconnect import CLIENT_ROOT, STEP_TIMEOUT_MS, VITE_SERVER, stop_vite

EXPECTED = ["각", "닭", "한", "\u97D3", "A", "글", "한", "한"]
PORT_PREFIX = b"KOREAN_IME_PORT="
LOCAL_VITE = """
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
childProcess.execFileSync = () => {
    throw new Error('Subprocess execution disabled. Use prebuilt local assets.');
};
syncBuiltinESMExports();
console.log = console.error;
""" + VITE_SERVER.replace(
    "console.log('MONITOR_RECONNECT_PORT=' + server.httpServer.address().port);",
    "process.stdout.write('KOREAN_IME_PORT=' + server.httpServer.address().port + '\\n');",
)

SETUP = """async () => {
    document.documentElement.lang = 'ko';
    window.fixture = await import('./tests/browser/korean-ime.js');
    await window.fixture.setup();
    const field = document.activeElement;
    if (!field.matches('textarea.remote-ime') || field.readOnly ||
        !document.hasFocus() || document.hidden) {
        throw new Error('LocalIme is not focused and writable');
    }
    window.imeTrace = [];
    for (const type of ['compositionstart', 'compositionupdate', 'compositionend',
                        'keydown', 'keyup']) {
        field.addEventListener(type, event => {
            const data = event instanceof CompositionEvent
                ? event.data : [event.key, event.code];
            window.imeTrace.push([type, data, event.isTrusted]);
        }, {capture: true});
    }
}"""


async def isolate(context, origin):
    async def route_http(route):
        request = route.request
        url = urlsplit(request.url)
        if (f"{url.scheme}://{url.netloc}" != origin or url.path == "/ws"
                or request.method != "GET"):
            await route.abort()
        elif url.path == "/" and request.is_navigation_request():
            await route.fulfill(
                content_type="text/html",
                headers={"Content-Security-Policy": "connect-src 'none'"},
                body='<!doctype html><meta charset="utf-8">',
            )
        else:
            response = await route.fetch(max_redirects=0, timeout=STEP_TIMEOUT_MS)
            try:
                if 300 <= response.status < 400:
                    await route.abort()
                else:
                    await route.fulfill(response=response)
            finally:
                await response.dispose()

    async def close_socket(socket):
        await socket.close()

    await context.route("**/*", route_http)
    await context.route_web_socket("**/*", close_socket)


async def check_ime(page):
    cdp = await page.context.new_cdp_session(page)
    commits = []

    async def stage(label, trace=(), text=None):
        actual = await page.evaluate("""async () => ({
            trace: window.imeTrace.splice(0),
            outgoing: await window.fixture.drain(),
        })""")
        outgoing = [] if text is None else [{"type": "text", "text": text}]
        if actual != {"trace": list(trace), "outgoing": outgoing}:
            raise AssertionError(f"{label}: expected {list(trace)!r}, {outgoing!r}; got {actual!r}")
        commits.extend(event["text"] for event in actual["outgoing"])

    async def update(text, first=False):
        await cdp.send("Input.imeSetComposition", {
            "text": text, "selectionStart": len(text), "selectionEnd": len(text),
        })
        start = [["compositionstart", "", True]] if first else []
        await stage(f"compose {text!r}", start + [["compositionupdate", text, True]])

    async def commit(text, composing=True):
        await cdp.send("Input.insertText", {"text": text})
        # Blink dispatches the update directly and queues the untrusted end.
        trace = [["compositionupdate", text, True], ["compositionend", text, False]]
        await stage(f"commit {text!r}", trace if composing else [], text)

    async def language_key(key, code):
        for action, event in (("rawKeyDown", "keydown"), ("keyUp", "keyup")):
            await cdp.send("Input.dispatchKeyEvent", {"type": action, "key": key, "code": code})
            await stage(f"{key} {event}", [[event, [key, code], True]])

    async def cancel(composing):
        await cdp.send("Input.imeSetComposition", {
            "text": "", "selectionStart": 0, "selectionEnd": 0,
        })
        trace = [["compositionupdate", "", True], ["compositionend", "", False]]
        await stage("cancel composition" if composing else "cancel after reset", trace if composing else [])

    await stage("setup")
    await language_key("HangulMode", "Lang1")
    for updates, text in [(("ㄱ", "가", "각"), "각"), (("ㄷ", "다", "달", "닭"), "닭"),
                          (("ㅎ", "하", "한"), "한"), (("한",), "\u97D3")]:
        for index, value in enumerate(updates):
            await update(value, first=index == 0)
        if text == "\u97D3":
            await language_key("HanjaMode", "Lang2")
        await commit(text)

    await update("취", first=True)
    await cancel(composing=True)

    await update("늦", first=True)
    # Synthetic pointer-down clears the field before the synthetic late end.
    await page.evaluate("""() => document.dispatchEvent(new PointerEvent('pointerdown'))""")
    await stage("reset before late termination")
    await page.evaluate("""() => document.activeElement.dispatchEvent(
        new CompositionEvent('compositionend', {data: '\\ub2a6', bubbles: true}))""")
    await stage("late synthetic termination", [["compositionend", "늦", False]])
    await cancel(composing=False)

    await language_key("HangulMode", "Lang1")
    await commit("A", composing=False)
    await language_key("HangulMode", "Lang1")
    for text in ("글", "한", "한"):
        await update(text, first=True)
        await commit(text)
    await stage("final drain")

    if commits != EXPECTED:
        raise AssertionError(f"Unexpected committed sequence {commits!r}")
    return commits


async def run():
    from playwright.async_api import async_playwright

    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            del os.environ[name]
    with TemporaryDirectory(prefix="rete-korean-ime-") as cache:
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": cache}
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", LOCAL_VITE, cache,
            cwd=CLIENT_ROOT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            line = await asyncio.wait_for(process.stdout.readline(), timeout=20)
            if not line.startswith(PORT_PREFIX):
                raise RuntimeError("Vite did not report its listening port")
            origin = f"http://127.0.0.1:{int(line[len(PORT_PREFIX):])}"
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, timeout=STEP_TIMEOUT_MS, env=env,
                    args=["--no-proxy-server", "--disable-background-networking",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                )
                try:
                    context = await browser.new_context(service_workers="block")
                    try:
                        context.set_default_timeout(STEP_TIMEOUT_MS)
                        await isolate(context, origin)
                        page = await context.new_page()
                        await page.goto(origin + "/")
                        try:
                            await page.evaluate(SETUP)
                            return await check_ime(page)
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
    print(json.dumps(commits, ensure_ascii=True, separators=(",", ":")))
