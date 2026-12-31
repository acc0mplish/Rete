"""Exercise Tailscale account management in Chrome with intercepted requests only.

Covers confirm-before-switch, cancel keeping the existing account, refresh,
add-account, load error/retry, empty (signed-out) list, and onChanged device
list refresh notifications. No real Tailscale or Tauri process is invoked.
"""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://rete-accounts.invalid"
TIMEOUT_MS = 5_000
VITE_BUNDLE = r"""
import { build } from "vite";

const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  define: { "import.meta.env.RETE_DESKTOP": "true" },
  resolve: { alias: { "@tauri-apps/api/core": process.argv[3] } },
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/ui-integration/tailscale-accounts-fixture.js",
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
COPY = {
    "en": {
        "title": "Tailscale accounts",
        "refresh": "Refresh",
        "add": "Add account",
        "empty": "No signed-in Tailscale accounts.",
        "loadError": "Could not load accounts.",
        "switched": "Account switched.",
        "added": "Sign-in finished. Check which account is in use.",
        "switching": "Switching account…",
        "adding": "Adding account…",
        "confirmAdd": lambda account: f"Add a new account while {account} is selected?",
        "confirmSwitch": lambda account: f"Switch to {account}?",
        "warn": "Changing the Tailscale connection on this Mac may interrupt ongoing sessions.",
    },
    "ko": {
        "title": "Tailscale 계정",
        "refresh": "새로고침",
        "add": "계정 추가 로그인",
        "empty": "로그인된 Tailscale 계정이 없습니다.",
        "loadError": "계정 목록을 불러오지 못했습니다.",
        "switched": "계정을 전환했습니다.",
        "added": "로그인 절차가 끝났습니다. 사용 중인 계정을 확인하세요.",
        "switching": "계정을 전환하는 중…",
        "adding": "계정을 추가하는 중…",
        "confirmAdd": lambda account: f"현재 {account} 계정에서 새 계정을 추가할까요?",
        "confirmSwitch": lambda account: f"{account} 계정으로 전환할까요?",
        "warn": "Tailscale 연결이 바뀌면 이 Mac의 진행 중인 세션이 중단될 수 있습니다.",
    },
}


def profile(pid, account, selected=False, tailnet="team", nickname=""):
    return {
        "id": pid,
        "account": account,
        "tailnet": tailnet,
        "nickname": nickname,
        "selected": selected,
    }


def initial_profiles(selected="alice"):
    return [
        profile("alice", "alice@example.invalid", selected == "alice", "team-a", "Alice"),
        profile("bob", "bob@example.invalid", selected == "bob", "team-b", "Bob"),
    ]


async def ready(page, lang):
    await expect(page.get_by_test_id("ts-refresh")).to_be_enabled()
    await expect(page.get_by_test_id("ts-refresh")).to_have_text(COPY[lang]["refresh"])


async def exercise(browser, files, locale):
    lang = "ko" if locale == "ko-KR" else "en"
    copy = COPY[lang]
    context = await browser.new_context(
        locale=locale, service_workers="block", viewport={"width": 900, "height": 900},
    )
    context.set_default_timeout(TIMEOUT_MS)
    await context.add_init_script(
        script="window.__RETE_TAILSCALE_ACCOUNTS__ = " + json.dumps(initial_profiles()) + ";"
    )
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

    async def calls(page):
        return await page.evaluate("fixture.calls")

    async def changed(page):
        return await page.evaluate("fixture.changed")

    async def set_accounts(page, value, error=False):
        await page.evaluate(
            "({ value, error }) => { fixture.accounts = value; fixture.accountsError = error; }",
            {"value": value, "error": error},
        )

    try:
        await context.route("**/*", route_request)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: failures.append(str(error)))
        await page.goto(ORIGIN + "/")

        section = page.get_by_test_id("tailscale-accounts")
        selected = page.locator('li[aria-current="true"] strong')
        switch_buttons = page.get_by_test_id("ts-switch")
        dialog = page.get_by_role("alertdialog")
        await ready(page, lang)
        await expect(section).to_contain_text(copy["title"])
        await expect(selected).to_have_text("alice@example.invalid", timeout=TIMEOUT_MS)
        await expect(switch_buttons).to_have_count(1)
        assert await calls(page) == [{"cmd": "tailscale_accounts", "args": None}]
        assert await changed(page) == 0

        # Switching asks for confirmation; cancel keeps the current account and
        # never touches the native account command.
        await switch_buttons.click()
        await expect(dialog).to_be_visible()
        await expect(dialog).to_have_attribute(
            "aria-label", copy["confirmSwitch"]("bob@example.invalid")
        )
        await expect(dialog).to_contain_text(copy["warn"])
        await expect(selected).to_have_text("alice@example.invalid")
        assert await calls(page) == [{"cmd": "tailscale_accounts", "args": None}]
        await page.get_by_test_id("ts-cancel").click()
        await expect(dialog).to_have_count(0)
        await expect(selected).to_have_text("alice@example.invalid")
        await expect(switch_buttons).to_have_count(1)
        assert await calls(page) == [{"cmd": "tailscale_accounts", "args": None}]
        assert await changed(page) == 0

        # Adding an account also confirms first; cancel is inert.
        await page.get_by_test_id("ts-add").click()
        await expect(dialog).to_have_attribute(
            "aria-label", copy["confirmAdd"]("alice@example.invalid")
        )
        await page.get_by_test_id("ts-cancel").click()
        await expect(dialog).to_have_count(0)
        assert await calls(page) == [{"cmd": "tailscale_accounts", "args": None}]

        # Confirmed switch: show pending state, call the native command once,
        # then update the selected account and notify device list refresh.
        before_changed = await changed(page)
        await switch_buttons.click()
        await page.get_by_test_id("ts-confirm").click()
        await expect(page.get_by_role("status").filter(has_text=copy["switching"])).to_be_visible()
        await page.wait_for_function("fixture.pending() === 1")
        assert await calls(page) == [
            {"cmd": "tailscale_accounts", "args": None},
            {"cmd": "tailscale_switch_account", "args": {"id": "bob"}},
        ]
        await page.evaluate("value => fixture.resolve(value)", initial_profiles("bob"))
        await expect(page.locator(".ts-success")).to_have_text(copy["switched"])
        await expect(selected).to_have_text("bob@example.invalid")
        await expect(switch_buttons).to_have_count(1)
        await expect(page.locator("li", has_text="alice@example.invalid").get_by_test_id("ts-switch")).to_have_count(1)
        assert await changed(page) > before_changed

        # Confirmed add: invokes the add command with no arguments and appends
        # the new account returned by the native side.
        before_changed = await changed(page)
        await page.get_by_test_id("ts-add").click()
        await expect(dialog).to_have_attribute(
            "aria-label", copy["confirmAdd"]("bob@example.invalid")
        )
        await page.get_by_test_id("ts-confirm").click()
        await expect(page.get_by_role("status").filter(has_text=copy["adding"])).to_be_visible()
        await page.wait_for_function("fixture.pending() === 1")
        assert (await calls(page))[-1] == {"cmd": "tailscale_add_account", "args": None}
        added = initial_profiles("bob") + [
            profile("carol", "carol@example.invalid", False, "team-c", "Carol")
        ]
        await page.evaluate("value => fixture.resolve(value)", added)
        await expect(page.locator(".ts-success")).to_have_text(copy["added"])
        await expect(switch_buttons).to_have_count(2)
        await expect(page.locator("li", has_text="carol@example.invalid")).to_be_visible()
        assert await changed(page) > before_changed

        # Refresh failure shows the load error and retry restores the list.
        await set_accounts(page, [], error=True)
        await page.get_by_test_id("ts-refresh").click()
        alert = page.get_by_role("alert")
        await expect(alert).to_contain_text(copy["loadError"])
        retry = page.get_by_test_id("ts-retry")
        await expect(retry).to_be_visible()
        await set_accounts(page, initial_profiles("bob"))
        await retry.click()
        await ready(page, lang)
        await expect(selected).to_have_text("bob@example.invalid")
        await expect(switch_buttons).to_have_count(1)
        await expect(page.get_by_role("alert")).to_have_count(0)

        # Signed-out state: empty account list, no switch controls, then refresh
        # recovers once an account is available again.
        await set_accounts(page, [])
        await page.get_by_test_id("ts-refresh").click()
        await expect(page.get_by_role("status")).to_have_text(copy["empty"])
        await expect(switch_buttons).to_have_count(0)
        await expect(selected).to_have_count(0)
        await set_accounts(page, initial_profiles("alice"))
        await page.get_by_test_id("ts-refresh").click()
        await expect(selected).to_have_text("alice@example.invalid")
        await expect(switch_buttons).to_have_count(1)

        assert not failures, failures
    finally:
        await context.close()


async def run():
    with TemporaryDirectory(prefix="rete-tailscale-accounts-") as directory:
        cache = Path(directory, "cache")
        cache.mkdir()
        environment = {var: str(cache) for var in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        stub = str(CLIENT / "tests/ui-integration/tailscale-invoke-stub.js")
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, str(cache), "true", stub,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        assert process.returncode == 0, "Fixture bundle failed"
        bundle = json.loads(stdout)
        files = {
            ORIGIN + "/": (HTML, "text/html; charset=utf-8"),
            ORIGIN + "/fixture.js": (bundle["/fixture.js"], "text/javascript; charset=utf-8"),
            ORIGIN + "/fixture.css": (bundle["/fixture.css"], "text/css; charset=utf-8"),
        }
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for locale in ("ko-KR", "en-US"):
                    await asyncio.wait_for(exercise(browser, files, locale), 30)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline Tailscale account confirm/cancel/refresh/empty coverage")
