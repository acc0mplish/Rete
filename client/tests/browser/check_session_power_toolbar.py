"""Exercise the real SessionToolbar in offline Chrome with a synthetic lease transport."""

import asyncio
import json
import os
from tempfile import TemporaryDirectory

if not __debug__:
    raise SystemExit("Run this fixture without Python optimization")

from playwright.async_api import async_playwright, expect

from check_session_power import BUNDLE, CLIENT

BUNDLE = BUNDLE.replace("tests/browser/session-power.js", "tests/browser/session-power-toolbar.js")
BUNDLE = BUNDLE.replace(
    '  build: {',
    """
  define: { "import.meta.env.VITE_RETE_LOCAL_POWER": JSON.stringify(process.argv[2]) },
  plugins: [{
    name: "offline-toolbar-runtime", enforce: "pre",
    resolveId(id) {
      if (id === "virtual:rete-module-routes") return "\\0fixture-routes";
      if (id === "./backend/web" || id === "./backend/tauri") return "\\0fixture-backend";
      if (id.endsWith("/riv-module") || id.endsWith("/riv-module.ts")) return "\\0fixture-riv";
    },
    load(id) {
      if (id === "\\0fixture-routes") return `
        export const BUILD_PROFILE = "full";
        export const EXCLUDED_MODULE_IDS = [];
        export const ACTIVE_MODULE_ROUTES = [];
      `;
      if (id === "\\0fixture-backend") return `
        export const webBackend = () => ({ kind: "web" });
        export const tauriBackend = () => { throw Error("No native runtime"); };
      `;
      if (id === "\\0fixture-riv") return "export const rivBackend = Promise.resolve(null);";
    },
  }],
  build: { assetsInlineLimit: file => file.endsWith("/components/smoke.webp") ? true : undefined,""",
)
ORIGIN = "http://toolbar.fixture.invalid/"
HTML = (
    '<!doctype html><meta charset="utf-8">'
    '<meta name="viewport" content="width=device-width, initial-scale=1">'
    '<meta http-equiv="Content-Security-Policy" '
    "content=\"default-src 'none'; img-src data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'\">"
    '<div id="root" style="min-height: 100vh"></div>'
)
HOST = "Remote host power"
REQUEST = "Hold sleep for this session"


async def action(page, name):
    await page.locator("#root").evaluate(
        '(root, detail) => root.dispatchEvent(new CustomEvent("fixture-action", { detail }))', name,
    )


async def evidence(page, requests, releases, held):
    expected = {"requests": requests, "releases": releases, "held": held}
    await page.wait_for_function(
        """expected => {
          const root = document.getElementById("root");
          if (root.dataset.error) throw Error(root.dataset.error);
          root.dispatchEvent(new Event("fixture-evidence"));
          const actual = JSON.parse(root.dataset.evidence);
          return JSON.stringify(actual) === JSON.stringify(expected);
        }""",
        arg=expected,
    )


async def exercise(page, enabled):
    toolbar = page.get_by_role("banner")
    trigger = toolbar.get_by_role("button", name=HOST)
    panel = toolbar.get_by_role("region", name=HOST)
    request = panel.get_by_role("button", name=REQUEST)
    await expect(toolbar.get_by_text("Fixture")).to_be_visible()
    await expect(trigger).to_have_count(0)
    await evidence(page, [], [], 0)
    await page.locator("#root").evaluate("root => root.dispatchEvent(new Event('fixture-check-asset'))")
    await action(page, "enable")
    if not enabled:
        await action(page, "battery")
        await action(page, "rerender")
        await expect(toolbar.get_by_text("Renamed")).to_be_visible()
        await expect(toolbar.get_by_role("button")).to_have_count(0)
        await evidence(page, [], [], 0)
        return

    await trigger.focus()
    await trigger.press("Enter")
    await expect(request).to_be_disabled()
    await expect(panel.get_by_role("status")).to_contain_text("Your organization disallows")
    await expect(panel).not_to_contain_text("42%")
    await expect(toolbar.get_by_role("button", name="This device’s power", exact=False)).to_have_count(0)
    await action(page, "allow")
    await expect(request).to_be_enabled()
    await expect(panel).to_contain_text("42%")
    await evidence(page, [], [], 0)
    await request.click()
    await expect(panel.get_by_role("button", name="Cancel request")).to_be_enabled()
    await action(page, "rerender")
    await expect(toolbar.get_by_text("Renamed")).to_be_visible()
    await expect(panel.get_by_role("button", name="Cancel request")).to_be_enabled()
    await action(page, "withdraw")
    await expect(panel.get_by_role("status")).to_contain_text("access was revoked")
    await expect(panel).not_to_contain_text("42%")
    await expect(request).to_be_disabled()
    await action(page, "wrong")
    await expect(trigger).to_have_count(0)
    await action(page, "second")
    await expect(trigger).to_have_attribute("aria-expanded", "false")
    await trigger.click()
    await expect(panel).to_contain_text("83%")
    await expect(panel).not_to_contain_text("42%")
    await request.click()
    await expect(panel.get_by_role("status")).to_contain_text("Sleep hold active")
    await action(page, "grant")
    await evidence(page, ["first", "second"], ["first"], 1)
    await panel.get_by_role("button", name="Release my sleep hold").click()
    await expect(request).to_be_enabled()
    await evidence(page, ["first", "second"], ["first", "second"], 0)
    await request.click()
    await expect(panel.get_by_role("status")).to_contain_text("Sleep hold active")
    await action(page, "popout")
    await expect(page.locator("header.popout-bar")).to_be_visible()
    await expect(trigger).to_have_count(0)
    await expect(panel).to_have_count(0)
    await evidence(page, ["first", "second", "second"], ["first", "second", "second"], 0)
    await action(page, "absent")
    await expect(page.locator("header.toolbar")).to_be_visible()
    await expect(trigger).to_have_count(0)
    await action(page, "second")
    await expect(trigger).to_be_visible()
    await action(page, "disable")
    await expect(trigger).to_have_count(0)
    await action(page, "battery")
    await expect(toolbar.get_by_role("button", name="이 기기 전원 · 67%", exact=False)).to_be_visible()
    korean = toolbar.get_by_role("button", name="원격 호스트 전원")
    await korean.click()
    korean_panel = toolbar.get_by_role("region", name="원격 호스트 전원")
    await expect(korean_panel).to_contain_text("83%")
    await action(page, "end")
    await expect(korean_panel.get_by_role("status")).to_contain_text("호스트 세션 연결이 종료되었습니다")
    await evidence(page, ["first", "second", "second"], ["first", "second", "second"], 0)
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")


async def run():
    with TemporaryDirectory(prefix="rete-session-power-toolbar-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for flag in ("1", "0"):
                    process = await asyncio.create_subprocess_exec(
                        "node", "--input-type=module", "--eval", BUNDLE, directory, flag,
                        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
                    )
                    try:
                        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
                    finally:
                        if process.returncode is None:
                            process.kill()
                            await process.wait()
                    if process.returncode or not stdout:
                        raise RuntimeError("Could not bundle the real toolbar fixture")
                    bundle = stdout.decode()
                    if flag == "0":
                        assert "session-power-control" not in bundle and "local-power-button" not in bundle
                    page = await browser.new_page(
                        locale="en-US", service_workers="block", viewport={"width": 320, "height": 800},
                    )
                    errors = []
                    page.on("pageerror", lambda error: errors.append(str(error)))

                    async def route_request(route):
                        if route.request.url == ORIGIN and route.request.is_navigation_request():
                            await route.fulfill(content_type="text/html", body=HTML)
                        else:
                            await route.abort()

                    await page.route("**/*", route_request)
                    await page.goto(ORIGIN, timeout=5000)
                    await page.context.set_offline(True)
                    await page.add_script_tag(content=bundle)
                    await asyncio.wait_for(exercise(page, flag == "1"), 30)
                    assert not errors, json.dumps(errors)
                    await page.close()
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: real session toolbar power opt-in, authorization, scope isolation, and lease cleanup")
