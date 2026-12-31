"""Exercise desktop Tailscale platform guidance in Chrome with intercepted requests only."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://rete-picker.invalid"
TIMEOUT_MS = 5_000
VITE_BUNDLE = r"""
import { build } from "vite";

const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  define: { "import.meta.env.RETE_DESKTOP": process.argv[2] },
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/tailscale-picker.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]))));
"""
HTML = """<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<link rel="stylesheet" href="/fixture.css">
<div id="root"></div>
<script type="module" src="/fixture.js"></script>
"""
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; "
       "img-src data:; font-src data:; form-action 'none'")
PEERS = {
    "status": "ok",
    "truncated": True,
    "peers": [{
        "dnsName": "relay.example.ts.net.",
        "ipv4": "100.64.0.2",
        "ipv6": "fd7a:115c:a1e0::2",
        "owner": "private fixture owner",
    }],
}
SIGNED_OUT = {"status": "signedOut"}
UNAVAILABLE = {"status": "unavailable"}
COPY = {
    "en": {
        "open": "Find Tailscale devices",
        "signedOut": "Tailscale is signed out. Sign in from the Tailscale app.",
        "signedOutWindows": "Tailscale is signed out. Open the Tailscale tray menu and choose Log in, then refresh.",
        "signedOutLinux": "Tailscale is signed out. Log in with the Tailscale client, then return here and refresh.",
        "unavailable": "Tailscale is unavailable on this device.",
        "unavailableWindows": "Tailscale is unavailable on this device. Install Tailscale for Windows, then refresh.",
        "unavailableLinux": "Tailscale is unavailable on this device. Install Tailscale for Linux, then refresh.",
        "signIn": "Sign in to Tailscale",
        "truncated": "Only some devices are shown. You can also enter the address manually.",
    },
    "ko": {
        "open": "Tailscale 기기 찾기",
        "signedOut": "Tailscale에서 로그아웃된 상태입니다. Tailscale 앱에서 로그인하세요.",
        "signedOutWindows": "Tailscale에서 로그아웃된 상태입니다. Tailscale 트레이 메뉴에서 로그인을 선택한 후 다시 조회하세요.",
        "signedOutLinux": "Tailscale에서 로그아웃된 상태입니다. Tailscale 클라이언트에서 로그인한 후 돌아와서 다시 조회하세요.",
        "unavailable": "이 기기에서 Tailscale을 사용할 수 없습니다.",
        "unavailableWindows": "이 기기에서 Tailscale을 사용할 수 없습니다. Windows용 Tailscale을 설치한 후 다시 조회하세요.",
        "unavailableLinux": "이 기기에서 Tailscale을 사용할 수 없습니다. Linux용 Tailscale을 설치한 후 다시 조회하세요.",
        "signIn": "Tailscale 로그인",
        "truncated": "일부 기기만 표시됩니다. 주소를 직접 입력할 수도 있습니다.",
    },
}
PLATFORMS = [
    ("windows", "Win32"),
    ("linux", "Linux x86_64"),
    ("mac", "MacIntel"),
]


def platform_text(copy, kind, state, desktop=True):
    if not desktop:
        return copy[state]
    if kind == "windows":
        return copy[state + "Windows"]
    if kind == "linux":
        return copy[state + "Linux"]
    return copy[state]


def platform_script(platform):
    return (
        "(() => { const value = " + json.dumps(platform) + "; "
        "Object.defineProperty(navigator, 'platform', "
        "{ configurable: true, get: () => value }); })();"
    )


async def exercise(browser, files, locale, kind, platform, desktop=True):
    lang = "ko" if locale == "ko-KR" else "en"
    copy = COPY[lang]
    context = await browser.new_context(
        locale=locale, service_workers="block", viewport={"width": 320, "height": 800},
    )
    context.set_default_timeout(TIMEOUT_MS)
    await context.add_init_script(script=platform_script(platform))
    failures = []

    async def route_request(route):
        request = route.request
        if request.method == "GET" and request.url in files:
            body, content_type = files[request.url]
            await route.fulfill(body=body, content_type=content_type,
                                headers={"Content-Security-Policy": CSP, "Cache-Control": "no-store"})
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    try:
        await context.route("**/*", route_request)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: failures.append(str(error)))
        await page.goto(ORIGIN + "/")
        assert await page.evaluate("navigator.platform") == platform
        find = page.get_by_test_id("tailscale-open")
        manual = page.get_by_test_id("manual-address")
        host = page.get_by_test_id("tailscale-host")
        port = page.get_by_test_id("tailscale-port")
        preview = page.get_by_test_id("tailscale-preview")
        apply = page.get_by_test_id("tailscale-apply")
        cancel = page.get_by_test_id("tailscale-cancel")
        refresh_button = page.get_by_test_id("tailscale-refresh")
        login = page.get_by_test_id("tailscale-login")
        login_hint = page.get_by_test_id("tailscale-login-hint")
        await expect(find).to_have_text(copy["open"])
        await expect(login_hint).to_have_count(1 if kind == "mac" and desktop else 0)
        assert await page.evaluate("fixture.calls.lookup") == 0

        await manual.fill("manual.invalid:443")
        await find.click()
        await page.evaluate("result => fixture.resolve(result)", SIGNED_OUT)
        await expect(page.get_by_role("status")).to_have_text(
            platform_text(copy, kind, "signedOut", desktop)
        )
        if desktop:
            await expect(refresh_button).to_have_text(
                "다시 조회" if lang == "ko" else "Refresh"
            )
        else:
            # Web has no native Tailscale controls to expose.
            await expect(refresh_button).to_have_count(0)
            await expect(login_hint).to_have_count(0)
        if kind == "mac" and desktop:
            # The native login button exists only on macOS desktop; leave it unclicked.
            await expect(login).to_have_count(1)
            await expect(login).to_have_text(copy["signIn"])
            await expect(login).to_be_enabled()
        else:
            await expect(login).to_have_count(0)

        if desktop:
            await refresh_button.click()
        else:
            # Web cannot refresh natively: cancel and reopen performs a fresh lookup.
            await cancel.click()
            await expect(find).to_have_attribute("aria-expanded", "false")
            await expect(page.get_by_role("status")).to_have_text("")
            await find.click()
        await page.evaluate("result => fixture.resolve(result)", PEERS)
        await expect(host.locator("option")).to_have_count(4)
        await expect(host).to_have_value("")
        await expect(port).to_have_value("443")
        await expect(apply).to_be_disabled()
        await expect(login).to_have_count(0)
        for candidate, endpoint in [
            ("relay.example.ts.net", "relay.example.ts.net:443"),
            ("100.64.0.2", "100.64.0.2:443"),
            ("fd7a:115c:a1e0::2", "[fd7a:115c:a1e0::2]:443"),
        ]:
            await host.select_option(candidate)
            await expect(preview).to_have_text(endpoint)
            await expect(manual).to_have_value("manual.invalid:443")
            assert await page.evaluate("fixture.calls.apply") == 0
        await expect(page.locator("body")).not_to_contain_text("private fixture")

        if desktop:
            await refresh_button.click()
        else:
            await expect(refresh_button).to_have_count(0)
            await cancel.click()
            await expect(find).to_have_attribute("aria-expanded", "false")
            await find.click()
        await page.evaluate("result => fixture.resolve(result)", UNAVAILABLE)
        await expect(page.get_by_role("status")).to_have_text(
            platform_text(copy, kind, "unavailable", desktop)
        )
        await expect(host).to_have_count(0)
        await expect(apply).to_have_count(0)
        await expect(login).to_have_count(0)
        if not desktop:
            await expect(refresh_button).to_have_count(0)
        await expect(manual).to_have_value("manual.invalid:443")
        assert await page.evaluate("fixture.calls") == {"lookup": 3, "apply": 0, "submit": 0}
        await cancel.click()
        await expect(find).to_have_attribute("aria-expanded", "false")
        await expect(page.get_by_role("status")).to_have_text("")
        for test_id in (
            "tailscale-host", "tailscale-port", "tailscale-preview",
            "tailscale-apply", "tailscale-cancel", "tailscale-refresh", "tailscale-login",
        ):
            await expect(page.get_by_test_id(test_id)).to_have_count(0)
        # Cancel must discard previous results; reopening starts one fresh lookup.
        await find.click()
        await page.evaluate("result => fixture.resolve(result)", PEERS)
        await expect(host).to_have_value("")
        await expect(port).to_have_value("443")
        await expect(apply).to_be_disabled()
        await expect(page.get_by_role("status")).to_have_text(copy["truncated"])
        assert await page.evaluate("fixture.calls") == {"lookup": 4, "apply": 0, "submit": 0}
        await cancel.click()
        await expect(find).to_have_attribute("aria-expanded", "false")
        assert not failures, failures
    finally:
        await context.close()


async def fixture_files(directory, name, desktop):
    cache = Path(directory, name)
    cache.mkdir()
    environment = {var: str(cache) for var in ("HOME", "USERPROFILE", "TMPDIR")}
    environment["PATH"] = os.environ.get("PATH", os.defpath)
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", VITE_BUNDLE, str(cache), "true" if desktop else "false",
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0, f"{name} fixture bundle failed"
    bundle = json.loads(stdout)
    return {
        ORIGIN + "/": (HTML, "text/html; charset=utf-8"),
        ORIGIN + "/fixture.js": (bundle["/fixture.js"], "text/javascript; charset=utf-8"),
        ORIGIN + "/fixture.css": (bundle["/fixture.css"], "text/css; charset=utf-8"),
    }


async def run():
    with TemporaryDirectory(prefix="rete-tailscale-platforms-") as directory:
        environment = {var: directory for var in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        bundles = {
            True: await fixture_files(directory, "desktop", True),
            False: await fixture_files(directory, "web", False),
        }
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for locale in ("ko-KR", "en-US"):
                    for kind, platform in PLATFORMS:
                        for desktop in (True, False):
                            await asyncio.wait_for(
                                exercise(browser, bundles[desktop], locale, kind, platform, desktop), 30
                            )
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline desktop Tailscale platform guidance")
