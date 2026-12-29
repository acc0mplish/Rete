"""Verify Chrome-generated synthetic PDF delivery through the session queue."""

if not __debug__:
    raise RuntimeError("Assertions required. Run Python without -O or -OO.")

import asyncio
import base64
from io import BytesIO
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect
from pypdf import PdfReader


CLIENT = Path(__file__).resolve().parents[2]
MARKER = "Rete synthetic print delivery 530"
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  define: { "import.meta.env.VITE_RETE_LOCAL_PRINT": JSON.stringify("1") },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: {
      input: "tests/browser/print-pdf.js",
      output: { format: "iife", codeSplitting: false },
    },
  },
});
const chunks = result.output.filter(file => file.type === "chunk");
if (chunks.length !== 1 || !chunks[0].isEntry) throw new Error("Expected one fixture script");
process.stdout.write(chunks[0].code);
"""
PAGE = """<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy"
 content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">"""
DENIED = "Session PDF output is blocked by policy or unavailable."
IDLE = "Review a synthetic local PDF before releasing a copy."


async def bundle(directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, str(directory),
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode or not stdout:
        raise RuntimeError("Could not bundle the print PDF fixture")
    return stdout.decode()


async def exercise(context, script, output):
    requests, errors, downloads = [], [], []
    context.on("request", lambda request: requests.append(request.url))
    source = await context.new_page()
    await source.set_content(
        f'{PAGE}<title>{MARKER}</title><h1 style="font-family:monospace">{MARKER}</h1>'
    )
    pdf = await source.pdf(format="A4")
    await source.close()
    reader = PdfReader(BytesIO(pdf), strict=True)
    assert len(reader.pages) == 1
    assert reader.pages[0].extract_text().strip() == MARKER

    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("download", lambda download: downloads.append(download))
    await page.set_content(PAGE + '<div id="root"></div>')
    await page.add_script_tag(content=script)
    await page.evaluate("source => window.mountPrintPdf(source)", base64.b64encode(pdf).decode("ascii"))
    panel = page.get_by_role("region", name="Session PDF queue")
    status = panel.get_by_role("status")
    consent = panel.get_by_role("checkbox")
    release = panel.get_by_role("button", name="Release one copy", exact=True)
    cancel = panel.get_by_role("button", name="Cancel PDF", exact=True)

    async def no_output(attempts=0):
        audit = await page.evaluate("window.printPdf.audit()")
        assert audit["attempts"] == attempts and audit["cleared"] and not audit["nativeCalls"], audit
        assert not downloads and not list(output.iterdir())

    async def start(index, label="Load PDF for review"):
        load = panel.get_by_role("button", name=label, exact=True)
        await expect(consent).not_to_be_checked()
        await expect(load).to_be_disabled()
        assert (await page.evaluate("window.printPdf.audit()"))["loads"] == index
        await consent.check()
        await load.click()
        await expect(release).to_have_count(0)
        await page.wait_for_function("count => window.printPdf.audit().loads === count", arg=index + 1)

    async def ready(index):
        await page.evaluate("index => window.printPdf.complete(index)", index)
        await expect(status).to_have_text("PDF ready for review.")
        await expect(panel.get_by_text(f"Synthetic PDF · {len(pdf):,} B", exact=True)).to_be_visible()
        await expect(release).to_be_enabled()

    await expect(status).to_have_text(DENIED)
    await expect(panel.get_by_role("button")).to_have_count(0)
    await expect(consent).to_have_count(0)
    await no_output()
    await page.evaluate("window.printPdf.policy(true)")

    await start(0)
    await ready(0)
    await no_output()
    await cancel.click()
    await expect(status).to_have_text("PDF cancelled.")
    await expect(release).to_have_count(0)
    await no_output()

    await start(1, "Retry PDF review")
    await ready(1)
    await page.evaluate("window.printPdf.policy(false)")
    await expect(status).to_have_text(DENIED)
    await expect(release).to_have_count(0)
    await no_output()
    await page.evaluate("window.printPdf.policy(true)")

    await start(2)
    await page.evaluate("window.printPdf.changeTarget('target-b')")
    await expect(status).to_have_text(IDLE)
    await page.evaluate("window.printPdf.complete(2)")
    await expect(status).to_have_text(IDLE)
    await expect(release).to_have_count(0)
    await no_output()

    await start(3)
    await ready(3)
    await page.evaluate("window.printPdf.failNextOutput()")
    await release.click()
    await expect(status).to_have_text("Could not prepare or release the PDF.")
    await expect(release).to_have_count(0)
    await no_output(1)

    await start(4, "Retry PDF review")
    await ready(4)
    await no_output(1)
    async with page.expect_download() as pending:
        await release.click()
    download = await pending.value
    assert download.suggested_filename == "released.pdf"
    destination = output / "released.pdf"
    await download.save_as(destination)
    await page.evaluate("window.printPdf.releaseUrl()")
    await expect(status).to_have_text("One local PDF copy released.")
    await expect(panel.get_by_role("button")).to_have_count(0)
    assert destination.read_bytes() == pdf
    assert list(output.iterdir()) == [destination] and len(downloads) == 1
    audit = await page.evaluate("window.printPdf.audit()")
    assert audit == {"loads": 5, "attempts": 2, "cleared": True, "nativeCalls": 0}, audit
    assert not requests and not errors, (requests, errors)


async def run():
    with TemporaryDirectory(prefix="rete-print-pdf-") as temp:
        directory = Path(temp)
        output = directory / "output"
        output.mkdir(mode=0o700)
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
                context = await browser.new_context(
                    locale="en-US", offline=True, service_workers="block", accept_downloads=True,
                )
                context.set_default_timeout(5000)
                await asyncio.wait_for(exercise(context, script, output), 45)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: Chrome PDF content, queue invalidation, output failure, retry, and byte-identical release")
