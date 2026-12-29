"""Check synthetic patch compliance in isolated 320px Chrome."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
VITE_BUNDLE = r"""
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/patch-posture.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing patch posture fixture bundle");
files.set("/", '<!doctype html><html lang="ko"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root" class="rete-ms"></div>' +
  '<script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
console.log(JSON.stringify(Object.fromEntries(
  [...files].map(([path, body]) => [path, { body: String(body), content_type: types[path] }]),
)));
"""
ORIGIN = "http://patch-posture.invalid"


async def exercise(context, assets):
    failures = []

    async def restrict(route):
        asset = assets.get(route.request.url)
        if route.request.method == "GET" and asset:
            await route.fulfill(**asset, headers={
                "Content-Security-Policy": "default-src 'none'; script-src 'self'; "
                "style-src 'self'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'",
            })
        else:
            failures.append(f"Unexpected HTTP request: {route.request.url}")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""window.policyViolations = [];
        addEventListener("securitypolicyviolation", e => policyViolations.push(e.violatedDirective));""")
    await page.goto(ORIGIN + "/")
    panel = page.get_by_role("region", name="패치 준수")
    status = page.get_by_role("status")
    await expect(panel).to_have_attribute("lang", "ko")
    await panel.get_by_role("button", name="다시 확인").focus()
    await page.keyboard.press("Enter")
    await expect(status).to_contain_text("미준수")
    for text in ("검증 실패", "필요", "보류", "유휴"):
        await expect(panel.get_by_text(text, exact=True)).to_be_visible()
    assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth === 320")
    assert await panel.evaluate("(panel) => panel.scrollWidth === panel.clientWidth")

    await page.get_by_role("button", name="English").click()
    panel = page.get_by_role("region", name="Patch compliance")
    await expect(panel).to_have_attribute("lang", "en")
    await expect(status).to_contain_text("Noncompliant")
    await page.get_by_role("button", name="Change approval").click()
    await expect(status).to_contain_text("current baseline")
    await expect(panel.get_by_text("Reported version", exact=True)).to_have_count(0)
    await panel.get_by_role("button", name="Check again").click()
    await expect(status).to_contain_text("Compliant")

    selection = await page.evaluate("window.patchFixture.lastRead.selection")
    check = panel.get_by_role("button", name="Check again")
    for switch, admin, source, pending in (
        ("Switch administrator", "fixture-next-admin", "original", False),
        ("Switch administrator", "fixture-admin", "original", True),
        ("Switch reader", "fixture-admin", "replacement", False),
        ("Switch reader", "fixture-admin", "original", True),
    ):
        if pending:
            await page.evaluate("window.patchFixture.defer()")
            await check.click()
            await page.wait_for_function("window.patchFixture.pending")
            await expect(status).to_contain_text("Checking patch compliance")
        await page.get_by_role("button", name=switch).click()
        await expect(status).to_contain_text("current baseline")
        await expect(panel.get_by_text("Reported version", exact=True)).to_have_count(0)
        if pending:
            await page.wait_for_function("window.patchFixture.aborted")
            await page.evaluate("""async () => {
                window.patchFixture.finish();
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            }""")
            await expect(status).to_contain_text("current baseline")
            await expect(panel.get_by_role("alert")).to_have_count(0)
        await check.click()
        await expect(status).to_contain_text("Compliant")
        assert await page.evaluate("window.patchFixture.lastRead") == {
            "admin": admin, "source": source, "selection": selection,
        }

    await page.evaluate("window.patchFixture.defer()")
    await panel.get_by_role("button", name="Check again").click()
    await expect(status).to_contain_text("Checking patch compliance")
    await page.wait_for_function("window.patchFixture.pending")
    await page.get_by_role("button", name="Switch organization").click()
    await expect(status).to_contain_text("current baseline")
    await page.wait_for_function("window.patchFixture.aborted")
    await page.evaluate("window.patchFixture.finish()")
    await panel.get_by_role("button", name="Check again").click()
    await expect(status).to_contain_text("Unknown")
    await expect(status).to_contain_text("No report for this product.")
    await expect(panel.get_by_text("Reported version", exact=True)).to_have_count(0)
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-patch-posture-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if process.returncode:
            raise RuntimeError("Could not bundle patch posture fixture")
        assets = {ORIGIN + path: asset for path, asset in json.loads(output).items()}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server",
                      "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                context = await browser.new_context(
                    locale="ko-KR", service_workers="block", reduced_motion="reduce",
                    viewport={"width": 320, "height": 800},
                )
                try:
                    await asyncio.wait_for(exercise(context, assets), 30)
                finally:
                    await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: 320px synthetic patch compliance")
