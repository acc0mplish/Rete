"""Verify revocation with a withheld cursor ACK in isolated Chrome."""
import asyncio
import json
import os
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_room_presence import BUNDLE, CLIENT, COPY, CSP, ORIGIN, PAGE

STREAM_BUNDLE = BUNDLE.replace(
    'logLevel: "error",',
    'define: {"import.meta.env.VITE_RETE_ROOM_PRESENCE_SYNTHETIC": \'"1"\'}, logLevel: "error",',
).replace(
    'write: false,', 'write: false, target: "es2023",',
).replace("browser/room-presence.js", "browser/room-presence-stream.js")


async def bundle(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", STREAM_BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0 and output, "Could not bundle presence stream fixture"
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

    async def fulfill(route):
        asset = remaining.pop(route.request.url, None) if route.request.method == "GET" else None
        if asset is None:
            violations.append(route.request.url)
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": mime + "; charset=utf-8", "Content-Security-Policy": CSP,
        })

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.goto(ORIGIN + "/")
    stalled = page.locator("#stalled-viewer")
    peer = page.locator("#remaining-viewer")
    for panel in (stalled, peer):
        await expect(panel.locator("circle.viewer-1")).to_have_count(1)
        await expect(panel.locator("line.viewer-1")).to_have_count(1)
    evidence = page.locator("#cursor-counts")
    await expect(evidence).to_have_text(json.dumps(
        dict(sent=0, delivered=0, withheld=0, acknowledged=1), separators=(",", ":"),
    ))

    await page.get_by_role("button", name="Stall cursor delivery").click()
    expected = json.dumps(dict(sent=1, delivered=1, withheld=1, acknowledged=1), separators=(",", ":"))
    await expect(evidence).to_have_text(expected)
    await page.get_by_role("button", name="Revoke viewer").click()
    await expect(stalled.get_by_role("status")).to_have_text(labels["denied"])
    await expect(stalled.locator("svg, li, button")).to_have_count(0)
    await expect(peer.get_by_text(f'{labels["viewer"]} 2', exact=True)).to_be_visible()
    await expect(peer.locator(".viewer-1")).to_have_count(0)
    await expect(evidence).to_have_text(expected)
    await page.get_by_role("button", name="Drop second ACK").click()
    await expect(peer.locator("circle.viewer-2")).to_have_count(1)
    await expect(peer.get_by_role("status")).to_have_text(labels["denied"], timeout=6500)
    await expect(peer.locator("svg, li, button")).to_have_count(0)
    assert not remaining and not violations, (remaining.keys(), violations)


async def run():
    with TemporaryDirectory(prefix="rete-room-presence-stream-") as directory:
        environment = {"HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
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
    print("PASS: stalled room presence revocation in isolated Chrome")
