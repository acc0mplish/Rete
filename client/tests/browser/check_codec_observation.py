"""Exercise codec observations in isolated 320px Chrome with strict synthetic routes."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-codec-observation-fixture.invalid"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; "
       "font-src 'self'; connect-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
PAGE = """<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root" class="rete-ms"></div><script type="module" src="/fixture.js"></script></html>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } }, oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: { input: "tests/browser/codec-observation.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" } },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(item => [
  "/" + item.fileName, String(item.type === "chunk" ? item.code : item.source),
]))));
"""
COPY = {
    "en-US": dict(
        title="Codec support observation", device="Device ID", read="Read",
        supported="Supported", unsupported="Unsupported", unreported="Unreported",
        decoderMissing="Controller decoder missing", noFailure="Not applicable",
        invalid="Check the synthetic device ID format.", denied="lookup for this device was denied",
        failed="Codec support evidence is unavailable.",
    ),
    "ko-KR": dict(
        title="코덱 지원 관측", device="기기 ID", read="조회",
        supported="지원", unsupported="미지원", unreported="미보고",
        decoderMissing="제어기 디코더 없음", noFailure="해당 없음",
        invalid="합성 기기 ID 형식을 확인하세요.", denied="조회가 거부되었습니다",
        failed="코덱 지원 근거를 조회할 수 없습니다.",
    ),
}


async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0 or not output:
        raise RuntimeError("Could not bundle the codec observation fixture")
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
    }


async def exercise(context, assets, labels):
    remaining = dict(assets)
    violations = []
    favicon = []

    async def fulfill(route):
        url = route.request.url
        if url == ORIGIN + "/favicon.ico" and route.request.method == "GET":
            favicon.append(url)
            await route.fulfill(status=204)
            return
        asset = remaining.pop(url, None) if route.request.method == "GET" else None
        if asset is None:
            violations.append(url)
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": mime + "; charset=utf-8", "Content-Security-Policy": CSP,
            "Cache-Control": "no-store",
        })

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.add_init_script("""
      window.policyViolations = [];
      addEventListener("securitypolicyviolation", event => policyViolations.push(event.violatedDirective));
    """)
    await page.goto(ORIGIN + "/")
    region = page.get_by_role("region", name=labels["title"], exact=True)
    field = region.get_by_label(labels["device"], exact=True)
    button = region.get_by_role("button", name=labels["read"], exact=True)
    current = region.get_by_test_id("codec-current")
    support = region.get_by_test_id("codec-support")
    failure = region.get_by_test_id("codec-failure")
    alert = region.get_by_role("alert")

    async def read(device):
        await field.fill(device)
        await button.click()

    await read("test-codec-a")
    await expect(current).to_have_text("AV1")
    await expect(support).to_have_text(labels["supported"])
    await expect(failure).to_have_text(labels["noFailure"])
    await read("test-codec-b")
    await expect(current).to_have_text("H.265 / HEVC")
    await expect(support).to_have_text(labels["unsupported"])
    await expect(failure).to_have_text(labels["decoderMissing"])
    await read("test-codec-unreported")
    await expect(current).to_have_text(labels["unreported"])
    await expect(support).to_have_text(labels["unreported"])
    await expect(failure).to_have_text(labels["unreported"])
    await expect(region.get_by_text(labels["unsupported"], exact=True)).to_have_count(0)
    reads = await page.evaluate("window.codecObservationFixture.reads.length")
    await read("real-device-1")
    await expect(alert).to_have_text(labels["invalid"])
    await expect(current).to_have_count(0)
    assert await page.evaluate("window.codecObservationFixture.reads.length") == reads
    await read("test-codec-denied")
    await expect(alert).to_contain_text(labels["denied"])
    await expect(current).to_have_count(0)
    await read("test-codec-extra")
    await expect(alert).to_have_text(labels["failed"])
    await expect(region).not_to_contain_text("test-model")
    assert await page.evaluate("""() => innerWidth === 320 &&
      document.documentElement.scrollWidth <= innerWidth &&
      document.querySelector(".codec-observation").scrollWidth <=
        document.querySelector(".codec-observation").clientWidth &&
      getComputedStyle(document.querySelector(".codec-observation")).getPropertyValue(
        "--klic-component-block-color-text").trim() !== "" &&
      document.querySelector('link[rel~="icon"]') === null && document.documentElement.lang.length === 2
    """)
    assert await region.get_attribute("lang") == ("ko" if labels["title"].startswith("코덱") else "en")
    assert "data:" not in PAGE
    assert await page.evaluate("window.policyViolations") == []
    assert not remaining and not violations, (remaining.keys(), violations, favicon)


async def run():
    with TemporaryDirectory(prefix="rete-codec-observation-") as directory:
        environment = {"HOME": directory, "USERPROFILE": directory, "TMPDIR": directory,
                       "PATH": os.environ.get("PATH", os.defpath)}
        assets = await bundle(directory, environment)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for locale, labels in COPY.items():
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block", reduced_motion="reduce",
                        viewport={"width": 320, "height": 800},
                    )
                    context.set_default_timeout(5_000)
                    try:
                        await asyncio.wait_for(exercise(context, assets, labels), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: codec support observations in isolated 320px Korean and English Chrome")
