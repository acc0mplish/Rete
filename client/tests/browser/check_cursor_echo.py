"""Check isolated CursorEcho rendering and hit testing in local Chrome."""

import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
ORIGIN = "http://cursor-echo.test"
VITE_BUNDLE = """
import { build } from "vite";

const result = await build({
  configFile: false, envFile: false, publicDir: false,
  define: { "import.meta.env.RETE_CURSOR_ECHO_LAB_FIXTURE": "true" },
  cacheDir: process.argv[1], logLevel: "silent",
  build: {
    write: false,
    rolldownOptions: { input: "tests/browser/cursor-echo.js" },
  },
});
const [entry] = result.output;
if (result.output.length !== 1 || entry.type !== "chunk" || !entry.isEntry) {
  throw new Error("Expected one CursorEcho fixture entry");
}
process.stdout.write(entry.code);
"""
HTML = """<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">
<title>Cursor echo fixture</title>
<style>
  .marker {
    position: fixed;
    z-index: 1;
    width: 12px;
    height: 12px;
    box-sizing: border-box;
    border-radius: 50%;
    transform: translate(-50%, -50%);
    pointer-events: none;
  }
  #actual { background: #174c99; }
  #predicted { border: 2px solid #174c99; }
  button { position: fixed; top: 84px; width: 72px; height: 32px; }
  #actual-target { left: 44px; }
  #stale-target { left: 144px; }
</style>
<h1>Cursor echo</h1>
<button id="actual-target">Actual target</button>
<button id="stale-target">Stale target</button>
<span id="actual" class="marker" aria-label="Actual cursor" hidden></span>
<span id="predicted" class="marker" aria-label="Predicted cursor" hidden></span>
<script type="module" src="/fixture.js"></script>
"""
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; "
    "img-src data:; connect-src 'none'; form-action 'none'"
)

async def assert_markers(page, actual_x, predicted_x=None):
    actual = page.locator("#actual")
    predicted = page.locator("#predicted")
    await expect(actual).to_be_visible()
    assert await actual.bounding_box() == {
        "x": actual_x - 6, "y": 94, "width": 12, "height": 12,
    }
    await expect(actual).to_have_css("background-color", "rgb(23, 76, 153)")
    if predicted_x is None:
        await expect(predicted).to_be_hidden()
    else:
        await expect(predicted).to_be_visible()
        assert await predicted.bounding_box() == {
            "x": predicted_x - 6, "y": 94, "width": 12, "height": 12,
        }
        await expect(predicted).to_have_css("background-color", "rgba(0, 0, 0, 0)")
        await expect(predicted).to_have_css("border-top-width", "2px")
        await expect(predicted).to_have_css("border-top-style", "solid")
        await expect(predicted).to_have_css("pointer-events", "none")

async def exercise(context, bundle):
    failures = []
    async def serve(route):
        request = route.request
        if request.method == "GET" and request.url == ORIGIN + "/":
            await route.fulfill(content_type="text/html", body=HTML,
                                headers={"Content-Security-Policy": CSP})
        elif request.method == "GET" and request.url == ORIGIN + "/fixture.js":
            await route.fulfill(content_type="text/javascript", body=bundle)
        else:
            failures.append(f"Unexpected HTTP request: {request.method} {request.url}")
            await route.abort()

    async def reject_socket(socket):
        failures.append(f"Unexpected WebSocket: {socket.url}")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""
      window.policyViolations = [];
      addEventListener("securitypolicyviolation", (event) => {
        policyViolations.push(event.violatedDirective);
      });
    """)
    await page.goto(ORIGIN + "/")
    await page.wait_for_function("window.cursorFixture !== undefined")
    assert await page.evaluate(
        "innerWidth === 320 && document.documentElement.scrollWidth === 320"
    )
    await expect(page.locator(".marker:visible")).to_have_count(0)

    async def sample(x, time):
        await page.evaluate("([x, time]) => cursorFixture.sample(x, time)", [x, time])

    async def enable(enabled):
        await page.evaluate("(enabled) => cursorFixture.setEnabled(enabled)", enabled)

    async def configure(**overrides):
        await page.evaluate("(options) => cursorFixture.configureLab(options)", {
            "profileId": "web-console-web-server", "platform": "Web",
            "role": "Local", "experimentEnabled": True, **overrides,
        })

    await enable(True)
    await sample(80, 0)
    await sample(120, 5)
    await assert_markers(page, 120)
    await enable(False)
    await configure()
    await sample(80, 10)
    await sample(120, 20)
    await assert_markers(page, 120)
    await enable(True)
    await assert_markers(page, 120)
    await sample(80, 30)
    await assert_markers(page, 80)
    await sample(120, 40)
    await assert_markers(page, 120, 160)
    await sample(80, 50)
    await assert_markers(page, 80, 40)
    await page.mouse.click(40, 100)
    assert await page.evaluate("cursorFixture.hits") == []
    await page.mouse.click(80, 100)
    assert await page.evaluate("cursorFixture.hits") == [["actual-target", True, 80, 100]]
    assert await page.evaluate("""() => {
      const hitX = cursorFixture.hits[0][2];
      const target = document.querySelector("#actual-target").getBoundingClientRect();
      const centerX = (id) => {
        const rect = document.getElementById(id).getBoundingClientRect();
        return rect.left + rect.width / 2;
      };
      return [hitX - (target.left + target.width / 2),
              Math.abs(centerX("actual") - hitX), Math.abs(centerX("predicted") - hitX)];
    }""") == [0, 0, 40]

    await enable(False)
    await assert_markers(page, 80)
    await sample(120, 60)
    await assert_markers(page, 120)
    await enable(True)
    await assert_markers(page, 120)
    await sample(80, 70)
    await assert_markers(page, 80)
    await sample(120, 80)
    await assert_markers(page, 120, 160)
    for mode, time in (("game", 90), ("relative", 130)):
        await page.evaluate("(mode) => cursorFixture.setMode(mode)", mode)
        await assert_markers(page, 120)
        await sample(80, time)
        await sample(120, time + 10)
        await assert_markers(page, 120)
        await page.evaluate("cursorFixture.setMode('absolute')")
        await sample(80, time + 20)
        await assert_markers(page, 80)
        await sample(120, time + 30)
        await assert_markers(page, 120, 160)

    for overrides, time in (
        ({"profileId": "controller-linux"}, 170),
        ({"role": "Controller"}, 210),
        ({"experimentEnabled": False}, 250),
    ):
        await configure(**overrides)
        await assert_markers(page, 120)
        await sample(80, time)
        await sample(120, time + 10)
        await assert_markers(page, 120)
        await configure()
        await sample(80, time + 20)
        await assert_markers(page, 80)
        await sample(120, time + 30)
        await assert_markers(page, 120, 160)

    decision = await page.evaluate("cursorFixture.decision")
    assert decision["module"] == "ui.cursor" and decision["status"] == "rejected"
    assert decision["evidence"] == "synthetic-only"
    assert decision["humanPerception"] == "not-tested"
    assert decision["adoptionChecks"]["status"] == "skipped"
    assert decision["adoptionChecks"]["reason"]
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures

async def run():
    with TemporaryDirectory(prefix="rete-cursor-echo-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_BUNDLE, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            bundle, _ = await asyncio.wait_for(process.communicate(), 30)
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        assert process.returncode == 0 and bundle, "Vite fixture bundle failed"
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                context = await browser.new_context(
                    service_workers="block", viewport={"width": 320, "height": 800},
                )
                await asyncio.wait_for(exercise(context, bundle), 30)
            finally:
                await browser.close()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: isolated 320px CursorEcho lab gate, target error, reset, and rejection")
