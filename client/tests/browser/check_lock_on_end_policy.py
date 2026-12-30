"""Verify the real lock-on-end setting with synthetic props in isolated Chrome."""

import asyncio
import json
import os
import re
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://lock-on-end-fixture.test"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/lock-on-end-policy.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]))));
"""
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<button id="before" aria-label="Before"></button><div id="root"></div><script type="module" src="/fixture.js"></script>"""
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src data:; font-src data:"


async def exercise(context, files, lang, width):
    errors = []

    async def serve(route):
        url = route.request.url
        path = url.removeprefix(ORIGIN)
        if route.request.method != "GET" or url != ORIGIN + path or path not in files:
            errors.append(f"Unexpected request: {url}")
            await route.abort()
            return
        body, content_type = files[path]
        await route.fulfill(body=body, content_type=content_type, headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.goto(ORIGIN + "/")
    setting = page.get_by_test_id("lock-on-end-setting")
    policy = setting.get_by_test_id("lock-on-end-policy")
    toggle = setting.get_by_role("checkbox").or_(setting.get_by_role("switch"))
    mismatch_marker = page.locator(
        '[data-testid="lock-on-end-setting"][data-lock-mismatch="true"], '
        '[data-testid="lock-on-end-setting"] [data-lock-mismatch="true"]'
    )
    title = "원격 제어 종료 시 화면 잠금" if lang == "ko" else "Lock the screen when remote control ends"
    readable = re.compile("[가-힣]" if lang == "ko" else "[A-Za-z]")
    await expect(toggle).to_have_accessible_name(title)
    await expect(toggle).to_have_accessible_description(re.compile("30"))

    async def assert_calls(expected):
        calls = await page.evaluate("lockOnEndFixture.calls")
        assert calls == expected and all(type(call) is bool for call in calls), calls

    async def assert_layout():
        await expect(toggle).to_be_in_viewport()
        assert await page.evaluate(
            """width => innerWidth === width && document.documentElement.scrollWidth <= width""", width
        )

    async def set_policy(**props):
        await page.evaluate("(props) => lockOnEndFixture.setPolicy(props)", props)

    async def unmanaged(actual):
        await expect(toggle).to_be_enabled()
        await expect(toggle).to_be_checked(checked=actual)
        await expect(policy).to_be_hidden()
        await expect(mismatch_marker).to_have_count(0)
        await assert_layout()

    async def locked(rule, *, reason=None, rejected=None, mismatch=False):
        await set_policy(rule=rule)
        await expect(toggle).to_be_disabled()
        await expect(toggle).to_be_checked()
        await expect(policy).to_be_visible()
        await expect(policy).to_be_in_viewport()
        await expect(policy).to_contain_text(readable)
        await expect(mismatch_marker).to_have_count(1 if mismatch else 0)
        if reason is not None:
            await expect(policy).to_contain_text(reason)
        if rejected is not None:
            await expect(setting).not_to_contain_text(rejected)
        await assert_layout()
        await page.locator("#before").focus()
        await toggle.evaluate("(element) => element.focus()")
        await page.keyboard.press("Space")
        await page.keyboard.press("Enter")
        await toggle.evaluate("(element) => element.click()")
        await assert_calls([True])
        return await policy.inner_text()

    await unmanaged(False)
    await page.locator("#before").focus()
    await page.keyboard.press("Tab")
    await expect(toggle).to_be_focused()
    await page.keyboard.press("Space")
    await assert_calls([True])

    reason = "합성 정책 사유" if lang == "ko" else "Synthetic policy reason"
    await locked(dict(kind="fixed", on=True, reason=reason), reason=reason)
    await locked(dict(kind="fixed", on=False, reason=reason), reason=reason, mismatch=True)
    conflict = await locked(dict(kind="conflict"))
    unavailable = await locked(dict(kind="unavailable"))
    assert conflict != unavailable

    for rule in (None, {}, [], False, "fixed", dict(kind="unknown"), dict(kind="fixed", reason=reason),
                 dict(kind="fixed", on=False, reason=" "), dict(kind="fixed", on=False, reason="🔒" * 161)):
        assert await locked(rule) == unavailable

    marker = "synthetic-invalid-marker"
    for value in ("true", 1, None):
        assert await locked(dict(kind="fixed", on=value, reason=marker), rejected=marker) == unavailable
    for value in (["synthetic-invalid-marker"], {"value": marker}):
        assert await locked(dict(kind="fixed", on=True, reason=value), rejected=marker) == unavailable
    for separator in ("\u0000", "\u0085", "\u2028", "\u202e", "\u2067"):
        reason = marker + separator + "test"
        assert await locked(dict(kind="fixed", on=True, reason=reason), rejected=marker) == unavailable

    await locked(dict(kind="fixed", on=True, reason="🔒" * 160), reason="🔒" * 160)
    markup = '<img data-fixture-injection src="/unexpected" onerror="window.injected=true">'
    await locked(dict(kind="fixed", on=True, reason=markup), reason=markup)
    await expect(setting.locator("[data-fixture-injection]")).to_have_count(0)
    assert await page.evaluate("window.injected === undefined")

    await set_policy()
    await unmanaged(True)
    await toggle.click()
    await expect(toggle).not_to_be_checked()
    await assert_calls([True, False])
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-lock-on-end-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            if process.returncode != 0:
                raise RuntimeError(f"Fixture build failed ({process.returncode})")
            bundle = json.loads(output)
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
        files = {"/": (HTML, "text/html"), "/fixture.js": (bundle["/fixture.js"], "text/javascript"),
                 "/fixture.css": (bundle["/fixture.css"], "text/css")}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            for lang, locale, width in (("en", "en-US", 320), ("en", "en-US", 1280),
                                        ("ko", "ko-KR", 320), ("ko", "ko-KR", 1280)):
                context = await browser.new_context(
                    locale=locale, viewport={"width": width, "height": 800}, service_workers="block",
                )
                try:
                    await exercise(context, files, lang, width)
                finally:
                    await context.close()


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("Run without Python optimization.")
    asyncio.run(run())
    print("PASS: English/Korean synthetic lock-on-end policy")
