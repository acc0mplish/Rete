"""Offline real-toolbar owner fixture, optionally backed by the compiled macOS hold driver."""

import argparse
import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_power_lifecycle import capture, check_count, driver
from check_session_power import COPY
from check_session_power_toolbar import BUNDLE, CLIENT, HTML, ORIGIN, action


@asynccontextmanager
async def host_for(executable):
    if executable:
        async with driver(executable) as host:
            yield host
    else:
        yield None


async def exercise(browser, bundle, host):
    held = False

    async def acquire(source):
        nonlocal held
        assert not held
        if host:
            await host.acquire(source)
        held = True

    async def release(source):
        nonlocal held
        assert held
        if host:
            await host.release(source)
        held = False

    context = await browser.new_context(
        service_workers="block", locale="en-US", viewport={"width": 320, "height": 800},
    )
    try:
        page = await context.new_page()
        page.set_default_timeout(5000)
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        await page.expose_binding("acquireTestHold", acquire)
        await page.expose_binding("releaseTestHold", release)
        async def route_request(route):
            if route.request.url == ORIGIN and route.request.is_navigation_request():
                await route.fulfill(content_type="text/html", body=HTML)
            else:
                await route.abort()

        await page.route("**/*", route_request)
        await page.goto(ORIGIN)
        await context.set_offline(True)
        await page.add_script_tag(content=bundle)

        async def evidence(requests, releases, active, stage):
            await page.wait_for_function(
                """expected => {
                  const root = document.getElementById("root");
                  if (root.dataset.error) throw Error(root.dataset.error);
                  root.dispatchEvent(new Event("fixture-evidence"));
                  const actual = JSON.parse(root.dataset.evidence);
                  return actual.requests === expected[0] && actual.releases === expected[1]
                    && actual.held === expected[2];
                }""",
                arg=[requests, releases, active],
            )
            assert held == bool(active), stage
            if host:
                await check_count(host, active, stage)

        toolbar = page.get_by_role("banner")
        title, local, request_name, *_ = COPY["en"]
        trigger = toolbar.get_by_role("button", name=title)
        panel = toolbar.get_by_role("region", name=title)
        request = panel.get_by_role("button", name=request_name)
        status = panel.get_by_role("status")
        await expect(toolbar.get_by_role("button", name=local, exact=False)).to_contain_text("67%")
        await expect(trigger).to_have_count(0)
        await action(page, "connect")
        await trigger.click()
        await expect(request).to_be_disabled()
        await expect(status).to_contain_text("Your organization disallows")
        await expect(panel).not_to_contain_text("42%")
        await evidence(0, 0, 0, "denied")
        if host:
            await host.command("allow", "ALLOWED")
        await action(page, "allow")
        await expect(panel).to_contain_text("42%")
        await evidence(0, 0, 0, "consent alone")
        await request.click()
        await expect(status).to_contain_text("Sleep hold active")
        await trigger.click()
        await expect(panel).to_have_count(0)
        await evidence(1, 0, 1, "panel closed")
        await action(page, "hide")
        await expect(toolbar).to_have_count(0)
        await evidence(1, 0, 1, "toolbar unmounted")
        await action(page, "show")
        await trigger.click()
        await expect(status).to_contain_text("Sleep hold active")
        await panel.get_by_role("button", name="Release my sleep hold").click()
        await expect(request).to_be_enabled()
        await evidence(1, 1, 0, "user release")
        await request.click()
        await expect(status).to_contain_text("Sleep hold active")
        await action(page, "revoke")
        await expect(request).to_be_disabled()
        await expect(status).to_contain_text("access was revoked")
        await expect(panel).not_to_contain_text("42%")
        await evidence(2, 2, 0, "policy revoked")
        await action(page, "allow")
        await request.click()
        await expect(status).to_contain_text("Sleep hold active")
        await action(page, "replace")
        await expect(trigger).to_have_attribute("aria-expanded", "false")
        await evidence(3, 3, 0, "owner replaced")
        await action(page, "korean")
        title, local, request_name, *_ = COPY["ko"]
        await expect(toolbar.get_by_role("button", name=local, exact=False)).to_contain_text("67%")
        await toolbar.get_by_role("button", name=title).click()
        panel = toolbar.get_by_role("region", name=title)
        request = panel.get_by_role("button", name=request_name)
        await expect(request).to_be_disabled()
        await action(page, "allow")
        await expect(panel).to_contain_text("83%")
        await expect(panel).not_to_contain_text("42%")
        await request.click()
        await evidence(4, 3, 1, "replacement held")
        await action(page, "hide")
        await expect(toolbar).to_have_count(0)
        await action(page, "end")
        await evidence(4, 4, 0, "disconnected without toolbar")
        await action(page, "show")
        await expect(toolbar).to_be_visible()
        await expect(toolbar.get_by_role("button", name=title)).to_have_count(0)
        assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        await page.set_viewport_size({"width": 1200, "height": 800})
        root = page.locator("#root")
        await action(page, "terminal")
        await expect(page.locator(".terminal-view")).to_be_visible()
        await expect(toolbar.get_by_role("button", name=title)).to_be_visible()
        await action(page, "hold")
        await evidence(5, 4, 1, "terminal owner")
        await action(page, "hide")
        await expect(toolbar).to_have_count(0)
        await evidence(5, 4, 1, "terminal hidden")
        await action(page, "end")
        await evidence(5, 5, 0, "terminal state closed while hidden")
        await expect(root).to_have_attribute("data-subscriptions", "0")
        await expect(root).to_have_attribute("data-watchers", "0")
        await action(page, "direct")
        await action(page, "show")
        for count, operation in [(6, "direct"), (7, "remove"), (8, "end")]:
            if operation == "end":
                await action(page, "direct")
            await expect(toolbar.get_by_role("button", name=title)).to_be_visible()
            await action(page, "hold")
            await evidence(count, count - 1, 1, "direct hold")
            await action(page, operation)
            await evidence(count, count, 0, f"direct {operation}")
            if operation != "direct":
                await expect(root).to_have_attribute("data-subscriptions", "0")
        assert not errors, errors
    finally:
        await context.close()


async def run(executable):
    with TemporaryDirectory(prefix="rete-power-owner-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        source = BUNDLE.replace("tests/browser/session-power-toolbar.js", "tests/browser/power-owner.js")
        source = source.replace('resolveId(id) {', """resolveId(id) {
          if (id === "@xterm/xterm/css/xterm.css") return "fixture-terminal-style";
        """).replace('load(id) {', """load(id) {
          if (id === "fixture-terminal-style") return "export {}";
        """)
        bundle = (await capture(
            "node", "--input-type=module", "--eval", source, directory, "1", cwd=CLIENT, env=env,
        )).decode()
        if not bundle:
            raise RuntimeError("Empty browser fixture")
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                async with host_for(executable) as host:
                    await asyncio.wait_for(exercise(browser, bundle, host), 60)
            finally:
                await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("test_executable", nargs="?", type=Path)
    args = parser.parse_args()
    if not __debug__ or (args.test_executable and sys.platform != "darwin"):
        parser.error("Use unoptimized Python. The compiled hold driver requires macOS.")
    asyncio.run(run(args.test_executable.resolve(strict=True) if args.test_executable else None))
    print("PASS: synthetic session power owner on the real toolbar")
