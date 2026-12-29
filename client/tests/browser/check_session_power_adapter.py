"""Exercise the SessionPower panel with two in-process synthetic peers."""

import asyncio
import os
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_session_power import BUNDLE, CLIENT


async def exercise(page, bundle):
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.set_content(
        '<!doctype html><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta http-equiv="Content-Security-Policy" '
        "content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'\">"
        '<div id="root"></div>'
    )
    await page.add_script_tag(content=bundle)
    first = page.locator("#first").get_by_role("region", name="Remote host power")
    second = page.locator("#second").get_by_role("region", name="Remote host power")
    absent = page.locator("#absent").get_by_role("region", name="Remote host power")
    status = first.get_by_role("status")
    request_name = "Hold sleep for this session"
    request = first.get_by_role("button", name=request_name)
    fixture = "window.sessionPowerAdapterFixture"

    await expect(absent.get_by_role("button", name=request_name)).to_be_disabled()
    await expect(absent.get_by_role("status")).to_contain_text("Host sleep hold is unavailable.")
    await expect(first).to_contain_text("persistent Prevent automatic sleeping setting is separate")
    await expect(first).to_contain_text("42%")
    await page.evaluate(f"{fixture}.omitCapability()")
    await expect(request).to_be_disabled()
    await expect(status).to_contain_text("Session sleep hold is excluded.")
    await expect(first).not_to_contain_text("42%")
    await page.evaluate(f"{fixture}.unsupported()")
    await expect(request).to_be_disabled()
    await expect(status).to_contain_text("Host sleep hold is unavailable.")
    assert (await page.evaluate(f"{fixture}.evidence()"))["acquisitions"] == 0
    await page.evaluate(f"{fixture}.restore()")
    await expect(request).to_be_enabled()

    await second.get_by_role("button", name=request_name).click()
    second_status = second.get_by_role("status")
    await expect(second_status).to_contain_text("Sleep hold active for this session.")
    await request.click()
    await expect(status).to_contain_text("Requesting sleep hold")
    await expect(request).to_be_disabled()
    await expect(first.get_by_role("button", name="Cancel request")).to_be_enabled()
    await page.evaluate(f"{fixture}.replaceScope()")
    await expect(status).to_contain_text("Waiting for sleep hold cleanup")
    await expect(request).to_be_disabled()
    await page.evaluate(f"{fixture}.finishGrant()")
    await expect(status).to_contain_text("Could not release your sleep hold.")
    await expect(request).to_be_disabled()
    await expect(page.get_by_role("main")).not_to_contain_text("private-")
    retry = first.get_by_role("button", name="Retry release")
    await retry.click()
    await expect(retry).to_have_count(0)
    await expect(status).to_contain_text("Waiting for sleep hold cleanup")
    await expect(request).to_be_disabled()
    await page.evaluate(f"{fixture}.finishRetry()")
    await expect(request).to_be_enabled()
    await expect(second_status).to_contain_text("Sleep hold active for this session.")
    assert await page.evaluate(f"{fixture}.evidence()") == {
        "acquisitions": 2, "releases": 2, "sameOriginalReceipt": True,
        "firstHeld": False, "secondHeld": True,
    }

    await request.click()
    await expect(status).to_contain_text("Sleep hold active for this session.")
    await first.get_by_role("button", name="Release my sleep hold").click()
    await expect(request).to_be_enabled()
    await expect(second_status).to_contain_text("Sleep hold active for this session.")
    await second.get_by_role("button", name="Release my sleep hold").click()
    await expect(second.get_by_role("button", name=request_name)).to_be_enabled()
    assert await page.evaluate(f"{fixture}.evidence()") == {
        "acquisitions": 3, "releases": 4, "sameOriginalReceipt": True,
        "firstHeld": False, "secondHeld": False,
    }
    assert not errors, errors


async def run():
    with TemporaryDirectory(prefix="rete-session-power-adapter-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval",
            BUNDLE.replace("tests/browser/session-power.js", "tests/browser/session-power-adapter.js"),
            directory, cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
        )
        try:
            stdout, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode or not stdout:
            raise RuntimeError("Could not bundle the synthetic session power adapter fixture")

        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                page = await browser.new_page(
                    locale="en-US", offline=True, service_workers="block",
                    viewport={"width": 320, "height": 800},
                )
                await asyncio.wait_for(exercise(page, stdout.decode()), 30)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: session power transport, disabled and pending controls, and isolated release retry")
