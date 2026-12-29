"""Exercise optional OCR with synthetic pixels and in-memory browser assets."""
import asyncio
import json
from pathlib import Path

from check_ocr_edit import exercise_editor

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-screen-ocr.invalid"
BUNDLE = """
import { build } from 'vite';
import react from '@vitejs/plugin-react';
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
  define: { 'import.meta.env.VITE_RETE_SCREEN_OCR': '"1"' },
  plugins: [react()],
  build: { write: false, cssCodeSplit: false, modulePreload: false, target: 'esnext',
    rolldownOptions: { input: 'tests/browser/screen-ocr.js',
      output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' } } }
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item =>
  ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]))));
"""
PAGE = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<canvas width="80" height="28" role="img" aria-label="Supplied synthetic sample"></canvas>
<main id="root"></main><script type="module" src="/fixture.js"></script></html>"""


async def bundle():
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, cwd=CLIENT,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise RuntimeError("OCR fixture bundle failed")
    files = json.loads(stdout)
    if not {"/fixture.js", "/fixture.css"} <= files.keys():
        raise RuntimeError("OCR fixture assets missing")
    mime = {".js": "text/javascript", ".css": "text/css"}
    return {ORIGIN + "/": (PAGE, "text/html")} | {
        ORIGIN + path: (body, mime[Path(path).suffix]) for path, body in files.items()
    }


async def exercise(context, files, expect):
    violations = []

    async def route_asset(route):
        response = files.get(route.request.url)
        if not response or route.request.method != "GET":
            violations.append(True)
            await route.abort()
            return
        body, content_type = response
        await route.fulfill(body=body, content_type=content_type, headers={
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
            "form-action 'none'; base-uri 'none'",
        })

    async def reject_socket(socket):
        violations.append(True)
        await socket.close()

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda _error: violations.append(True))
    await page.add_init_script("""
        window.ocrFixtureCspViolation = false;
        document.addEventListener("securitypolicyviolation", () => {
            window.ocrFixtureCspViolation = true;
        });
    """)
    await page.goto(ORIGIN + "/")
    panel = page.get_by_role("region", name="Local screen OCR", exact=True)
    sample = page.get_by_role("img", name="Supplied synthetic sample")
    original = await sample.evaluate("canvas => canvas.toDataURL()")
    read = panel.get_by_role("button", name="Recognize region")
    copy = panel.get_by_role("button", name="Copy text")
    result = panel.get_by_role("textbox", name="Recognized text", exact=True)
    status = panel.get_by_role("status")
    await expect(read).to_be_disabled()
    await panel.get_by_role("checkbox").check()
    for label, value in [("Left", "2"), ("Top", "1"), ("Width", "24"), ("Height", "12")]:
        await panel.get_by_role("textbox", name=label, exact=True).fill(value)

    await page.evaluate("screenOcrFixture.change('copyPolicy', 'deny')")
    await read.click()
    await expect(result).to_have_value("<b>Rete synthetic</b>")
    await expect(panel.locator("b")).to_have_count(0)
    await copy.click()
    await expect(status).to_have_text("Clipboard approval or a local clipboard writer is unavailable.")
    await page.evaluate("screenOcrFixture.change('copyPolicy', 'allow')")
    data = await page.evaluate("screenOcrFixture.inspect()")
    assert data["reads"] == [[24, 12, 255]] and data["copies"] == 0
    await exercise_editor(page, panel, expect, "en")

    await page.evaluate("screenOcrFixture.mode('wait')")
    await read.click()
    await expect(status).to_have_text("Working…")
    await panel.get_by_role("button", name="Cancel").click()
    await page.evaluate("screenOcrFixture.complete()")
    await expect(status).to_have_text("OCR cancelled.")
    await expect(result).to_have_count(0)
    assert (await page.evaluate("screenOcrFixture.inspect()"))["aborted"]

    await page.evaluate("screenOcrFixture.mode('fail')")
    await read.click()
    await expect(status).to_have_text("OCR action failed.")
    await expect(sample).to_be_visible()
    assert await sample.evaluate("canvas => canvas.toDataURL()") == original
    await page.evaluate("screenOcrFixture.render('ko')")
    korean = page.get_by_role("region", name="로컬 화면 문자 인식", exact=True)
    await expect(korean).to_be_visible()
    await page.evaluate("screenOcrFixture.mode('normal')")
    await korean.get_by_role("button", name="영역 인식").click()
    await exercise_editor(page, korean, expect, "ko")
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    await page.evaluate("screenOcrFixture.render('ko', false)")
    await expect(korean).to_have_count(0)
    assert await page.evaluate("[localStorage.length, sessionStorage.length]") == [0, 0]
    data = await page.evaluate("screenOcrFixture.inspect()")
    assert data["copies"] == 2
    assert data["reads"] == [[24, 12, 255]] * 5
    assert all(set(event) == {"action", "decision", "outcome"} for event in data["audit"])
    assert "Rete synthetic" not in json.dumps(data["audit"])
    assert not violations and not await page.evaluate("window.ocrFixtureCspViolation")


async def main():
    from playwright.async_api import async_playwright, expect

    files = await bundle()
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--disable-component-update", "--disable-sync",
            "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            context = await browser.new_context(
                service_workers="block", viewport={"width": 320, "height": 720},
            )
            context.set_default_timeout(5_000)
            await asyncio.wait_for(exercise(context, files, expect), 40)
        finally:
            await browser.close()
    print("PASS: local synthetic OCR, cancellation, permissions and compact layout")


if __name__ == "__main__":
    asyncio.run(main())
