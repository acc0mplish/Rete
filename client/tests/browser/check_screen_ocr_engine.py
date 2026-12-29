"""Optional offline acceptance for the browser OCR adapter and local Tesseract."""
import asyncio
import base64
import binascii
import json
from pathlib import Path
import shutil
import subprocess

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-screen-ocr-engine.invalid"
WIDTH, HEIGHT = 640, 144
PIXELS = WIDTH * HEIGHT
ENCODED_LENGTH = 4 * ((PIXELS + 2) // 3)
PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<link rel="icon" href="/favicon.ico"><title>Local OCR fixture</title></head>
<body><canvas width="640" height="144"></canvas>
<script type="module" src="/fixture.js"></script></body></html>"""
BUNDLE = """
import { build } from 'vite';
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: 'silent',
  define: { 'import.meta.env.VITE_RETE_SCREEN_OCR': '"1"' },
  build: { write: false, modulePreload: false, target: 'esnext',
    rolldownOptions: { input: process.argv[1],
      output: { entryFileNames: 'fixture.js' } } }
});
const [entry] = result.output;
if (result.output.length !== 1 || entry.type !== 'chunk' ||
    entry.fileName !== 'fixture.js' || entry.imports.length ||
    entry.dynamicImports.length) throw new Error('Unexpected OCR fixture assets');
process.stdout.write(JSON.stringify(entry.code));
"""


def run_tesseract(argv, *, image=None):
    try:
        result = subprocess.run(
            argv, input=image, stdin=subprocess.DEVNULL if image is None else None,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=True,
        )
        return result.stdout.decode("utf-8")
    except (OSError, subprocess.SubprocessError, UnicodeError):
        raise RuntimeError("Local Tesseract invocation failed") from None


def recognize(engine, pixels, language, model_args):
    header = f"P6\n{WIDTH} {HEIGHT}\n255\n".encode("ascii")
    rgb = bytearray(3 * PIXELS)
    for channel in range(3):
        rgb[channel::3] = pixels
    output = run_tesseract(
        [engine, "stdin", "stdout", *model_args, "-l", language, "--psm", "7"],
        image=header + rgb,
    )
    if len(output) > 256:
        raise RuntimeError("Unexpected OCR output size")
    return output.removesuffix("\n")


async def exercise(context, script, engine, languages, model_args, check_font):
    violations = []
    attempts = 0
    completed = 0
    page = await context.new_page()
    assets = {
        ORIGIN + "/": (200, PAGE, "text/html"),
        ORIGIN + "/fixture.js": (200, script, "text/javascript"),
        ORIGIN + "/favicon.ico": (204, "", "image/x-icon"),
    }

    async def route_asset(route):
        response = assets.get(route.request.url)
        if response is None or route.request.method != "GET":
            violations.append(True)
            await route.abort()
            return
        status, body, content_type = response
        await route.fulfill(status=status, body=body, content_type=content_type, headers={
            "Content-Security-Policy": "default-src 'none'; script-src 'self'; img-src 'self'; "
            "frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
        })

    async def reject_socket(socket):
        violations.append(True)
        await socket.close()

    async def detect(source, width, height, encoded):
        nonlocal attempts, completed
        attempts += 1
        if (attempts > len(languages) or source["page"] != page or source["frame"] != page.main_frame
                or source["frame"].url != ORIGIN + "/"
                or type(width) is not int or type(height) is not int
                or (width, height) != (WIDTH, HEIGHT)
                or not isinstance(encoded, str) or len(encoded) != ENCODED_LENGTH
                or not encoded.isascii()):
            raise ValueError("Unexpected synthetic OCR request")
        language = languages[attempts - 1]
        try:
            pixels = base64.b64decode(encoded, validate=True)
        except binascii.Error:
            raise ValueError("Invalid synthetic OCR encoding") from None
        if len(pixels) != PIXELS or set(pixels) != {0, 255}:
            raise ValueError("Invalid synthetic OCR pixels")
        result = await asyncio.to_thread(recognize, engine, pixels, language, model_args)
        completed += 1
        return result

    await context.route("**/*", route_asset)
    await context.route_web_socket("**/*", reject_socket)
    context.on("request", lambda request: violations.append(True)
               if request.url not in assets or request.method != "GET" else None)
    await page.expose_binding("detectSyntheticOcr", detect)
    page.on("pageerror", lambda _error: violations.append(True))
    await page.add_init_script("""
        window.ocrFixtureCspViolation = false;
        document.addEventListener("securitypolicyviolation", () => {
            window.ocrFixtureCspViolation = true;
        });
    """)
    await page.goto(ORIGIN + "/")
    if check_font:
        await check_font(context, page)
    result = await page.evaluate("window.runScreenOcrEngineFixture()")
    if result is not True or attempts != len(languages) or completed != attempts:
        raise RuntimeError("Synthetic OCR recognition or policy check failed")
    if violations or await page.evaluate("window.ocrFixtureCspViolation"):
        raise RuntimeError("OCR fixture violated offline browser restrictions")


async def main():
    engine = shutil.which("tesseract")
    if not engine or "eng" not in run_tesseract([engine, "--list-langs"]).splitlines():
        print("SKIP: local Tesseract with eng required")
        return

    await run_fixture(engine)
    print("PASS: local Tesseract recognized synthetic text and respected revocation")


async def run_fixture(engine, *, entry="screen-ocr-engine.js", languages=("eng",),
                      model_args=(), check_font=None):
    from playwright.async_api import Error, async_playwright

    bundle = await asyncio.to_thread(
        subprocess.run, ["node", "--input-type=module", "--eval", BUNDLE, f"tests/browser/{entry}"],
        cwd=CLIENT, stdout=subprocess.PIPE, check=True, timeout=30,
    )
    script = json.loads(bundle.stdout)
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--disable-component-update", "--disable-sync",
            "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            context = await browser.new_context(service_workers="block", offline=True)
            context.set_default_timeout(5_000)
            try:
                await asyncio.wait_for(
                    exercise(context, script, engine, languages, model_args, check_font), 95,
                )
            except Error:
                raise RuntimeError("OCR browser fixture failed") from None
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
