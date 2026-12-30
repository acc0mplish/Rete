"""Run the synthetic relay diagnostics browser fixture with no listening server."""

import asyncio
import json
from pathlib import Path

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://relay-fixture.invalid"
BUILD = """
import { build } from "vite";
const { output } = await build({
    configFile: false, envFile: false, publicDir: false,
    logLevel: "silent", css: { postcss: { plugins: [] } },
    oxc: { jsx: { runtime: "automatic" } },
    build: {
        write: false, modulePreload: false, cssCodeSplit: false,
        rolldownOptions: {
            input: "tests/browser/relay-compatibility.js",
            output: { codeSplitting: false, entryFileNames: "fixture.js",
                      assetFileNames: "fixture[extname]" },
        },
    },
});
console.log(JSON.stringify(Object.fromEntries(output.map(
    (item) => [item.fileName, item.type === "chunk" ? item.code : String(item.source)]
))));
"""
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self'; img-src data:">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">
<main></main><script type="module" src="/fixture.js"></script>"""


async def verify(page, lang, web):
    await page.evaluate("args => window.renderRelayCompatibility(...args)",
                        [lang, web, {"tcpOnlyRequested": True}])
    guide = page.locator("main > details")
    await guide.locator("summary").press("Enter")
    verdict = guide.locator("[data-relay-compatibility]")
    await expect(verdict).to_be_visible()
    await expect(verdict).to_have_attribute("data-relay-compatibility", "unknown")
    unknown = await verdict.inner_text()
    await expect(verdict.locator("li")).to_have_attribute("data-relay-reason", "evidence-missing")

    await page.evaluate("args => window.renderRelayCompatibility(...args)", [
        lang, web,
        {"tcpOnlyRequested": True, "routeScope": "public", "device": "unsupported", "trust": "expired"},
        {"kind": "serverUnreachable", "detail": "synthetic-private.invalid:7383"},
    ])
    await expect(verdict).to_have_attribute("data-relay-compatibility", "denied")
    reasons = await verdict.locator("li").evaluate_all(
        "items => items.map(item => item.dataset.relayReason)"
    )
    if reasons != ["policy-denied", "device-unsupported", "trust-expired"]:
        raise AssertionError(reasons)
    await expect(guide).not_to_contain_text("synthetic-private.invalid")
    if await page.evaluate("document.documentElement.scrollWidth > innerWidth"):
        raise AssertionError("Relay diagnostics overflow the viewport")
    denied = await verdict.inner_text()

    await page.evaluate("args => window.renderRelayCompatibility(...args)", [lang, web, None])
    await expect(guide).to_have_count(0)
    return unknown, denied


async def verify_draft(page, lang):
    main = page.locator("main")
    extra = main.locator('[data-relay-reason="controller-unsupported"]')

    async def render(address):
        await page.evaluate("args => window.renderRelayDraft(...args)", [lang, address])

    await render("https://relay-fixture.invalid:443")
    await expect(main).not_to_have_text("")
    await expect(extra).to_have_count(0)
    scheme_guidance = await main.inner_text()
    for address in ("tcp://relay-fixture.invalid:443", "  TcP://relay-fixture.invalid:443"):
        await render(address)
        await expect(main).to_contain_text(scheme_guidance)
        await expect(extra).to_be_visible()
        await expect(extra).to_contain_text("TCP")
        if await page.evaluate("document.documentElement.scrollWidth > innerWidth"):
            raise AssertionError("Relay draft guidance overflows the viewport")
    controller_guidance = await extra.inner_text()
    for address in ("relay-fixture.invalid:443", "udp://relay-fixture.invalid:443"):
        await render(address)
        await expect(main).not_to_have_text("")
        await expect(extra).to_have_count(0)
    await render(":443")
    await expect(extra).to_have_count(0)
    return controller_guidance


async def verify_admissions(page):
    complete = dict(tcpOnlyRequested=True, controller="supported", host="supported",
                    server="supported", privateOnly=True, routeScope="private",
                    version="compatible", trust="verified", authentication="verified")
    cases = [
        (complete, "review-required", ["spec-review-required"]),
        (dict(complete, privateOnly=False, device="supported"),
         "review-required", ["spec-review-required"]),
        (dict(complete, device="unsupported"), "denied", ["device-unsupported"]),
        (dict(complete, controller="unsupported"), "denied", ["controller-unsupported"]),
        (dict(complete, host="unsupported"), "denied", ["host-unsupported"]),
        (dict(complete, routeScope="public", device="unsupported", controller="unsupported",
              host="unsupported", server="unsupported", version="incompatible",
              trust="mismatch", authentication="failed"), "denied",
         ["policy-denied", "device-unsupported", "controller-unsupported", "host-unsupported",
          "server-unsupported", "version-incompatible", "trust-mismatch", "authentication-failed"]),
        (dict(complete, tcpOnlyRequested=False, controller="unsupported"), "not-requested", []),
    ]
    for field in complete:
        incomplete = dict(complete, device="supported")
        del incomplete[field]
        cases.append((incomplete, "unknown", ["evidence-missing"]))
    for observation, verdict, reasons in cases:
        actual = await page.evaluate("observation => window.evaluateRelayCompatibility(observation)", observation)
        if actual != {"verdict": verdict, "reasons": reasons}:
            raise AssertionError((observation, actual, verdict, reasons))


async def main():
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUILD,
        cwd=CLIENT, stdout=asyncio.subprocess.PIPE,
    )
    stdout, _ = await process.communicate()
    if process.returncode != 0:
        raise RuntimeError("Fixture bundle failed")
    bundle = json.loads(stdout)
    if set(bundle) != {"fixture.js", "fixture.css"}:
        raise RuntimeError("Unexpected fixture assets")
    assets = {
        ORIGIN + "/": ("text/html", HTML),
        ORIGIN + "/fixture.js": ("text/javascript", bundle["fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", bundle["fixture.css"]),
    }
    unexpected = []

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in assets:
            content_type, body = assets[route.request.url]
            await route.fulfill(content_type=content_type, body=body)
        else:
            unexpected.append("HTTP request")
            await route.abort()

    async def reject_socket(route):
        unexpected.append("WebSocket")
        await route.close()

    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(channel="chrome", args=[
            "--disable-background-networking", "--disable-component-update",
            "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
        ])
        try:
            context = await browser.new_context(
                service_workers="block", viewport={"width": 320, "height": 800},
            )
            await context.route("**/*", restrict)
            await context.route_web_socket("**/*", reject_socket)
            page = await context.new_page()
            page.set_default_timeout(5000)
            page.on("pageerror", lambda error: unexpected.append(str(error)))
            await page.goto(ORIGIN + "/")
            await page.wait_for_function("typeof window.renderRelayCompatibility === 'function'")
            for width in (320, 1280):
                await page.set_viewport_size({"width": width, "height": 800})
                for web in (False, True):
                    english = await verify(page, "en", web)
                    korean = await verify(page, "ko", web)
                    if any(en == ko for en, ko in zip(english, korean)):
                        raise AssertionError("Expected distinct Korean and English text")
                if await verify_draft(page, "en") == await verify_draft(page, "ko"):
                    raise AssertionError("Expected localized TCP-only draft guidance")
            await verify_admissions(page)
            if unexpected:
                raise AssertionError(unexpected)
        finally:
            await browser.close()


if __name__ == "__main__":
    asyncio.run(main())
