"""Exercise the protected microphone menu and controller with synthetic events."""

import asyncio
import json
import os
import re
from itertools import product
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_virtual_recovery import BUNDLE as RECOVERY_BUNDLE, CLIENT, CSP, TIMEOUT_MS

BUNDLE = (
    RECOVERY_BUNDLE.replace("tests/browser/virtual-recovery.js", "tests/browser/protected-microphone.js")
    .replace('import * as displayExtension from "/src/modules/entries/display-extension.tsx";', "")
    .replace(
        '{ module: "display.extension", load: async () => displayExtension }',
        '{ module: "media.mic", load: () => window.protectedMicrophone.loadMic() }',
    )
)
ORIGIN = "https://protected-microphone.invalid"
COPY = {
    "en": (
        "Microphone",
        "The host blocks remote input and microphone forwarding until screen and local input protection are both active.",
        "Turn microphone forwarding back on to resume.",
    ),
    "ko": (
        "마이크", "호스트의 화면과 로컬 입력이 모두 보호될 때까지 원격 입력과 마이크 전달이 차단됩니다.",
        "다시 보내려면 마이크 전달을 직접 켜세요.",
    ),
}
REQUIRED = "input-protection-required"


async def exercise(context, files, lang, delayed, late):
    failures = []
    assets = {
        ORIGIN + path: (files[path], media_type)
        for path, media_type in (
            ("/", "text/html"), ("/fixture.js", "text/javascript"), ("/fixture.css", "text/css")
        )
    }
    async def restrict(route):
        asset = assets.get(route.request.url)
        if route.request.method == "GET" and asset:
            body, media_type = asset
            await route.fulfill(body=body, headers={
                "Content-Type": media_type + "; charset=utf-8",
                "Content-Security-Policy": CSP,
                "Permissions-Policy": "microphone=(), camera=()",
                "Cache-Control": "no-store",
            })
        else:
            failures.append(f"Unexpected request: {route.request.url}")
            await route.abort()
    async def reject_socket(socket):
        failures.append(f"Unexpected WebSocket: {socket.url}")
        await socket.close()
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""
        addEventListener("securitypolicyviolation", event =>
            window.policyViolations.push(event.violatedDirective));
        window.policyViolations = [];
    """)
    await page.goto(ORIGIN + "/")
    await page.evaluate("args => window.protectedMicrophone.setup(...args)", [lang, delayed])
    menu_name, warning, resume = COPY[lang]
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    menu = page.get_by_role("button", name=menu_name, exact=True)
    await menu.click()
    toggle = page.get_by_test_id("protected-mic-toggle").and_(page.get_by_role("checkbox"))
    notice = page.get_by_text(warning, exact=True).and_(page.locator(".notice"))
    alert = page.get_by_role("alert").filter(has_text=warning)
    blocked_name = re.compile(r"^.+\s+" + re.escape(warning) + r"$")
    async def report(event_type, state, detail=None):
        await page.evaluate("event => window.protectedMicrophone.report(event)", {
            "type": event_type, "state": state, "detail": detail,
        })
    async def snapshot(enabled, commands, effects):
        actual = await page.evaluate("window.protectedMicrophone.read()")
        assert actual == {
            "enabled": enabled,
            "commands": [{"cmd": "mic", "sid": 7, "enabled": value} for value in commands],
            "effects": effects,
        }, actual
    async def blocked():
        await expect(toggle).to_be_visible()
        await expect(toggle).not_to_be_checked()
        await expect(toggle).to_be_disabled()
        await expect(toggle).to_have_accessible_name(blocked_name)
        await expect(notice).to_be_visible()
        await expect(alert).to_be_visible()
        await expect(alert).to_have_text(warning)
        await expect(page.locator("body")).not_to_contain_text(REQUIRED)
    async def restored():
        await expect(menu).to_have_attribute("aria-expanded", "true")
        await expect(toggle).to_be_enabled()
        await expect(toggle).not_to_be_checked()
        await expect(toggle).not_to_have_accessible_name(re.compile(re.escape(warning)))
        await expect(notice).to_have_count(0)
        await expect(alert).to_have_count(0)
    await restored()
    await snapshot(False, [], [])
    # In the late case the controller never receives a privacy warning.
    if not late:
        await report("privacy", "unavailable", REQUIRED)
        await blocked()
        await page.evaluate("window.protectedMicrophone.enable(true)")
        await snapshot(False, [], [])
    await report("privacy", "on")
    await restored()
    await snapshot(False, [], [])
    await toggle.check()
    if not delayed:
        await page.evaluate("window.protectedMicrophone.resolveAdapter()")
    effects = [] if delayed else ["start"]
    await snapshot(True, [True], effects)

    stopped = [] if delayed else ["stop"]
    if not late:
        await report("privacy", "failed", REQUIRED)
        await blocked()
        await snapshot(False, [True, False], effects + stopped)
        await page.evaluate("window.protectedMicrophone.enable(true)")
        await report("mic", "ready")
        await snapshot(False, [True, False], effects + stopped)
    else:
        await report("privacy", "on")
    await report("mic", "failed", REQUIRED)
    if not late:
        await blocked()
        await report("privacy", "on")
    await restored()
    await expect(toggle).to_have_accessible_name(re.compile(re.escape(resume) + r"$"))
    await expect(page.locator("body")).not_to_contain_text(REQUIRED)
    if delayed and late:
        await page.evaluate("window.protectedMicrophone.resolveAdapter()")
    await snapshot(False, [True, False], effects + stopped)
    await report("mic", "ready")
    await snapshot(False, [True, False], effects + stopped)
    await toggle.check()
    if delayed and not late:
        # Both generations awaited the same module load. Only the fresh attempt may start.
        await page.evaluate("window.protectedMicrophone.resolveAdapter()")
    await snapshot(True, [True, False, True], effects + stopped + ["start"])
    await toggle.uncheck()
    await snapshot(False, [True, False, True, False], effects + stopped + ["start", "stop"])
    await report("mic", "failed", "synthetic device error")
    await expect(toggle).to_have_accessible_name(re.compile(r"synthetic device error"))
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-protected-mic-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, str(Path(directory) / "vite"),
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), timeout=30)
            assert process.returncode == 0, "Fixture bundling failed"
            files = json.loads(output)
        finally:
            if process.returncode is None:
                process.kill()
                await process.communicate()
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=[
                    "--disable-background-networking", "--disable-component-update", "--disable-sync",
                    "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                ],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    for delayed, late in product((False, True), repeat=2):
                        context = await browser.new_context(locale=locale, service_workers="block")
                        try:
                            await asyncio.wait_for(exercise(context, files, lang, delayed, late), 30)
                        finally:
                            await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: protected microphone menu and controller in English and Korean")
