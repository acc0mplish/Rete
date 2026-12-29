"""Mount actual optional OCR bundles in Chrome using only synthetic inputs."""
import asyncio
import json
from pathlib import Path

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-ocr-profiles.invalid"
BUNDLE = """
import { build } from 'vite';
import react from '@vitejs/plugin-react';
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
  define: { 'import.meta.env.VITE_RETE_SCREEN_OCR': JSON.stringify(process.argv[1]) },
  plugins: [react()],
  build: { write: false, cssCodeSplit: false, modulePreload: false, target: 'esnext',
    rolldownOptions: { input: 'tests/browser/ocr-profiles.js',
      output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' } } }
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item =>
  ['/' + item.fileName, item.type === 'chunk' ? item.code : item.source]))));
"""
PAGE = """<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<canvas width="32" height="24"></canvas><main></main>
<script type="module" src="/fixture.js"></script></html>"""
MIME = {".js": "text/javascript", ".css": "text/css"}
ENGLISH = "Local screen OCR"
KOREAN = "로컬 화면 문자 인식"


async def bundle(flag):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, flag,
        cwd=CLIENT, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise RuntimeError(f"OCR profile build {flag} failed")
    assets = json.loads(stdout)
    assert "/fixture.js" in assets
    css = "/fixture.css" in assets
    assert css == (flag == "1")
    html = PAGE + ('<link rel="stylesheet" href="/fixture.css">' if css else "")
    return {ORIGIN + "/": (html, "text/html")} | {
        ORIGIN + path: (body, MIME[Path(path).suffix]) for path, body in assets.items()
    }


async def select_region(panel, labels):
    await panel.get_by_role("checkbox").check()
    for label, value in zip(labels, ["0", "0", "16", "12"], strict=True):
        await panel.get_by_role("textbox", name=label, exact=True).fill(value)


async def wait_for_eval(page, predicate):
    async def poll():
        while not await page.evaluate(predicate):
            await asyncio.sleep(0.05)

    try:
        await asyncio.wait_for(poll(), timeout=5)
    except asyncio.TimeoutError as error:
        raise AssertionError(f"OCR fixture predicate timed out: {predicate}") from error


async def exercise_enabled(page, expect, english):
    await expect(english).to_have_count(0)
    await page.evaluate("ocrProfiles.render('en')")
    await expect(english).to_be_visible()
    for field in ("enabled", "organizationAllows", "licenseAllows", "localRecognitionAvailable"):
        for value in (False, None):
            await page.evaluate("([field, value]) => ocrProfiles.change(field, value)", [field, value])
            await expect(english).to_have_count(0)
            assert (await page.evaluate("ocrProfiles.inspect()"))["reads"] == 0
            await page.evaluate("field => ocrProfiles.change(field, true)", field)
            await expect(english).to_be_visible()
            await expect(english.get_by_role("checkbox")).not_to_be_checked()

    await select_region(english, ["Left", "Top", "Width", "Height"])
    read = english.get_by_role("button", name="Recognize region")
    copy = english.get_by_role("button", name="Copy text")
    result = english.get_by_role("textbox", name="Recognized text", exact=True)
    status = english.get_by_role("status")
    await page.evaluate("ocrProfiles.capture('captureConsent', 'deny')")
    await read.click()
    await expect(status).to_have_text("Sample capture requires explicit consent.")
    assert (await page.evaluate("ocrProfiles.inspect()"))["reads"] == 0
    await page.evaluate("ocrProfiles.capture('captureConsent', 'allow')")
    await read.click()
    await expect(result).to_have_value("Rete OCR")
    await page.evaluate("ocrProfiles.capture('copyPolicy', 'deny')")
    await copy.click()
    await expect(status).to_have_text("Clipboard approval or a local clipboard writer is unavailable.")
    assert (await page.evaluate("ocrProfiles.inspect()"))["copies"] == 0
    await page.evaluate("ocrProfiles.capture('copyPolicy', 'allow')")
    await copy.click()
    await expect(status).to_have_text("Text copied.")

    for action, button in [("copy", copy), ("read", read)]:
        if action == "read":
            await select_region(english, ["Left", "Top", "Width", "Height"])
        await page.evaluate("action => ocrProfiles.delay(action)", action)
        await button.click()
        await expect(status).to_have_text("Working…")
        await wait_for_eval(page, f"ocrProfiles.inspect().pendingAction === {json.dumps(action)}")
        revoked = await page.evaluate("ocrProfiles.withdrawAndResolve()")
        assert revoked["aborted"] and (action != "read" or revoked["pixelsCleared"])
        await expect(english.get_by_role("checkbox")).not_to_be_checked()
        await expect(result).to_have_count(0)

    await page.evaluate("ocrProfiles.render('ko')")
    korean = page.get_by_role("region", name=KOREAN)
    await expect(korean).to_be_visible()
    await select_region(korean, ["왼쪽", "위쪽", "너비", "높이"])
    await korean.get_by_role("button", name="영역 인식").click()
    await expect(korean.get_by_role("textbox", name="인식된 텍스트", exact=True)).to_have_value("로컬 문자 인식")
    data = await page.evaluate("ocrProfiles.inspect()")
    assert data["reads"] == 3 and data["copies"] == 1
    assert [event["outcome"] for event in data["audit"]] == [
        "consent", "recognized", "clipboard", "copied", "inactive", "inactive", "recognized",
    ]
    assert all(set(event) == {"action", "decision", "outcome"} for event in data["audit"])
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")


async def exercise(context, files, expect, enabled):
    violations = []

    async def route_asset(route):
        response = files.get(route.request.url)
        if not response or route.request.method != "GET":
            violations.append(route.request.url)
            await route.abort()
            return
        body, content_type = response
        await route.fulfill(body=body, content_type=content_type, headers={
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; "
            "form-action 'none'; base-uri 'none'",
        })

    async def reject_socket(socket):
        violations.append("websocket")
        await socket.close()

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.add_init_script("""
        window.ocrCspViolation = false;
        document.addEventListener("securitypolicyviolation", () => { window.ocrCspViolation = true; });
    """)
    await page.goto(ORIGIN + "/")
    await wait_for_eval(page, "window.ocrProfiles !== undefined")
    assert await page.evaluate("ocrProfiles.included") == enabled
    english = page.get_by_role("region", name=ENGLISH)
    if enabled:
        await exercise_enabled(page, expect, english)
    else:
        await page.evaluate("ocrProfiles.render('en')")
        await expect(english).to_have_count(0)
        assert await page.evaluate("ocrProfiles.inspect()") == {
            "reads": 0, "copies": 0, "audit": [], "pendingAction": None,
        }
    assert not violations and not await page.evaluate("window.ocrCspViolation")


async def main():
    from playwright.async_api import async_playwright, expect

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--disable-component-update", "--disable-sync",
            "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            for flag in ("0", "1"):
                files = await bundle(flag)
                context = await browser.new_context(
                    service_workers="block", viewport={"width": 320, "height": 720},
                )
                try:
                    context.set_default_timeout(5_000)
                    await asyncio.wait_for(exercise(context, files, expect, flag == "1"), 45)
                finally:
                    await context.close()
        finally:
            await browser.close()
    print("PASS: OCR profile artifacts, live refusals, withdrawal and bilingual mounts")


if __name__ == "__main__":
    asyncio.run(main())
