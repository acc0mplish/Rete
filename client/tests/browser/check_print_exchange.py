"""Exercise the opt-in exchange across isolated Chrome BrowserContexts."""

if not __debug__:
    raise RuntimeError("Assertions required. Run Python without -O or -OO.")

import asyncio
import base64
from io import BytesIO
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from check_print_pdf import BUNDLE, CLIENT, PAGE
from playwright.async_api import async_playwright, expect
from pypdf import PdfReader


MARKER = "Rete synthetic host print exchange 640"
IDLE = "Review a synthetic local PDF before releasing a copy."
FAILED = "Could not prepare or release the PDF."


async def bundle(directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval",
        BUNDLE.replace('"tests/browser/print-pdf.js"', '"tests/browser/print-exchange.js"'),
        str(directory), cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode or not stdout:
        raise RuntimeError("Could not bundle the print exchange fixture")
    return stdout.decode()


def assert_document(pdf):
    reader = PdfReader(BytesIO(pdf), strict=True)
    assert len(reader.pages) == 1
    assert reader.pages[0].extract_text().strip() == MARKER


async def exercise(browser, script, output):
    requests, errors, downloads = [], [], []
    for_host = await browser.new_context(offline=True, service_workers="block")
    for_controller = await browser.new_context(
        locale="en-US", offline=True, service_workers="block", accept_downloads=True,
    )
    for context in (for_host, for_controller):
        context.set_default_timeout(3000)
        context.on("request", lambda request: requests.append(request.url))
    host = await for_host.new_page()
    controller = await for_controller.new_page()
    for page in (host, controller):
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("download", lambda download: downloads.append(download))
    await host.set_content(
        f'{PAGE}<title>{MARKER}</title><h1 style="font-family:monospace">{MARKER}</h1>'
    )
    pdf = await host.pdf(format="A4")
    assert_document(pdf)
    await host.add_script_tag(content=script)
    await host.evaluate("source => window.mountPrintHost(source)", base64.b64encode(pdf).decode("ascii"))
    await controller.set_content(PAGE + '<div id="root"></div>')
    await controller.add_script_tag(content=script)
    await controller.evaluate("window.mountPrintController()")

    panel = controller.get_by_role("region", name="Session PDF queue")
    status = panel.get_by_role("status")
    consent = panel.get_by_role("checkbox")
    release = panel.get_by_role("button", name="Release one copy", exact=True)
    cancel = panel.get_by_role("button", name="Cancel PDF", exact=True)

    async def start(count, label="Retry PDF review"):
        load = panel.get_by_role("button", name=label, exact=True)
        await expect(consent).not_to_be_checked()
        await expect(load).to_be_disabled()
        assert await controller.evaluate("window.controllerPrint.loads()") == count - 1
        await consent.check()
        await load.click()
        await expect(release).to_have_count(0)
        await controller.wait_for_function("count => window.controllerPrint.loads() === count", arg=count)
        return await controller.evaluate("window.controllerPrint.request()")

    async def respond(request):
        return await host.evaluate("request => window.hostPrint.respond(request)", request)

    async def deliver(response):
        await controller.evaluate("response => window.controllerPrint.deliver(response)", response)

    async def no_release(message):
        await expect(status).to_have_text(message)
        await expect(release).to_have_count(0)
        assert not downloads and not output.exists()

    async def ready():
        await expect(status).to_have_text("PDF ready for review.")
        await expect(panel.get_by_text(f"Synthetic PDF · {len(pdf):,} B", exact=True)).to_be_visible()
        await expect(release).to_be_enabled()
        assert not downloads and not output.exists()

    await host.evaluate("window.hostPrint.policy(false)")
    refused = await respond(await start(1, "Load PDF for review"))
    assert refused is None and await host.evaluate("window.hostPrint.renders()") == 0
    await deliver(refused)
    await no_release(FAILED)
    await host.evaluate("window.hostPrint.policy(true)")

    valid = await start(2)
    for change in ({"localPeerId": "other"}, {"connectionEpoch": 42}):
        invalid = {"id": 2**53 - 1, "scope": {**valid["scope"], **change}}
        assert await respond(invalid) is None
    assert await host.evaluate("window.hostPrint.renders()") == 0
    cancelled = await respond(valid)
    assert cancelled is not None
    await cancel.click()
    await deliver(cancelled)
    await no_release("PDF cancelled.")

    original = await respond(await start(3))
    assert original is not None
    await controller.evaluate("window.controllerPrint.changeEpoch(2)")
    await no_release(IDLE)
    wrong_epoch = await start(4, "Load PDF for review")
    assert wrong_epoch["scope"]["connectionEpoch"] == 2
    assert await respond(wrong_epoch) is None
    await deliver({"request": {**original["request"], "id": wrong_epoch["id"]}, "pdf": original["pdf"]})
    await no_release(FAILED)

    await host.evaluate("window.hostPrint.changeEpoch(2)")
    await deliver(await respond(await start(5)))
    await ready()
    await controller.evaluate("window.controllerPrint.withdraw()")
    await release.click()
    await no_release(FAILED)

    await controller.evaluate("window.controllerPrint.restore()")
    await deliver(await respond(await start(6)))
    await ready()
    async with controller.expect_download() as pending:
        await release.click()
    download = await pending.value
    assert download.suggested_filename == "released.pdf"
    await download.save_as(output)
    await controller.evaluate("window.controllerPrint.cleanup()")
    await expect(status).to_have_text("One local PDF copy released.")
    await expect(release).to_have_count(0)
    actual = output.read_bytes()
    assert actual == pdf
    assert_document(actual)
    assert await controller.evaluate("window.controllerPrint.cleared()")
    assert len(downloads) == 1 and not requests and not errors, (requests, errors)


async def run():
    with TemporaryDirectory(prefix="rete-print-exchange-") as temp:
        directory = Path(temp)
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), temp)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        script = await bundle(directory / "vite", env)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=5000,
                downloads_path=directory / "downloads",
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                await asyncio.wait_for(exercise(browser, script, directory / "released.pdf"), 45)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: isolated Chrome host PDF exchange and byte-identical controller download")
