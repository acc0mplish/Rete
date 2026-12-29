"""Compare generated canvas frames across three independent Chrome viewer pages."""
import asyncio
import json
import os
from tempfile import TemporaryDirectory
from urllib.parse import urldefrag

from playwright.async_api import async_playwright, expect

from check_room_fanout import BUNDLE, CLIENT, CSP, ORIGIN, PAGE

DISPLAY_BUNDLE = BUNDLE.replace("room-fanout.js", "room-display.js").replace(
    "logLevel:", """define: { "process.env.NODE_ENV": '"development"', "import.meta.env.VITE_RETE_ROOM_DISPLAY_SYNTHETIC": '"1"' },
    logLevel:""",
).replace('cssCodeSplit: false,', 'cssCodeSplit: false, target: "es2023",')


async def assets(directory, environment):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", DISPLAY_BUNDLE, directory,
        cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0 and output, "Could not bundle the display fixture"
    files = json.loads(output)
    assert set(files) == {"/fixture.css", "/fixture.js"}, files.keys()
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.js": ("text/javascript", files["/fixture.js"]),
        ORIGIN + "/fixture.css": ("text/css", files["/fixture.css"]),
    }


async def frame(page, sequence):
    canvas = page.get_by_role("img", name=f"Generated frame {sequence}", exact=True)
    await expect(canvas).to_be_visible()
    await expect(canvas).to_be_in_viewport()
    assert await page.evaluate("document.documentElement.scrollWidth <= innerWidth")
    pixels = await canvas.evaluate("""canvas => {
      const context = canvas.getContext("2d");
      return Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data);
    }""")
    tile = (sequence - 1) % 24
    background, foreground = [21, 35, 60, 255], [99, 230, 190, 255]
    row = background * (tile % 6 * 32) + foreground * 32 + background * ((5 - tile % 6) * 32)
    expected = background * (192 * (tile // 6 * 32)) + row * 32 + background * (192 * ((3 - tile // 6) * 32))
    assert pixels == expected, f"Incorrect canvas pixels for frame {sequence} in {page.url}"
    return pixels


async def ended(page, reason):
    await expect(page.get_by_role("status")).to_have_text(reason)
    await expect(page.locator("canvas")).to_be_hidden()
    assert await page.locator("canvas").evaluate("""canvas =>
      canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height).data.every(value => value === 0)
    """)


async def exercise(context, files, gate_denial):
    violations = []

    async def fulfill(route):
        asset = files.get(urldefrag(route.request.url).url) if route.request.method == "GET" else None
        if asset is None:
            violations.append(route.request.url)
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={"Content-Type": mime, "Content-Security-Policy": CSP})

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", fulfill)
    await context.route_web_socket("**/*", reject_socket)
    await context.add_init_script("""
      window.displayViolations = [];
      addEventListener("securitypolicyviolation", event => displayViolations.push(event.violatedDirective));
    """)

    def observe(page):
        page.on("pageerror", lambda error: violations.append(str(error)))

    context.on("page", observe)
    host = await context.new_page()
    await host.goto(ORIGIN + "/")

    async def click(page, label):
        await page.get_by_role("button", name=label, exact=True).click()

    async def wait_display(predicate):
        async def poll():
            while not await first.evaluate(predicate):
                await asyncio.sleep(0.02)
        await asyncio.wait_for(poll(), 5)

    async def invite(slot):
        async with host.expect_popup() as popup:
            await click(host, f"Open viewer {slot}")
        viewer = await popup.value
        await expect(viewer.get_by_role("status")).to_have_text("No frame")
        assert await viewer.evaluate("displayMounts") == 2
        assert await viewer.opener() == host
        return viewer

    await expect(host.get_by_role("button", name="Generate frame")).to_have_count(0)
    await click(host, "Opt in")
    first, second, slow = [await invite(slot) for slot in (1, 2, 3)]
    assert len(context.pages) == 4 and len({first.url, second.url, slow.url}) == 3
    await click(host, "Generate frame")
    images = [await frame(page, 1) for page in (first, second, slow)]
    assert images[0] == images[1] == images[2]

    if gate_denial:
        await click(host, "Deny viewing")
        for viewer in (first, second, slow):
            await ended(viewer, "Viewing gate denied")
    else:
        await click(slow, "Pause reading")
        for page in (slow, first):
            await page.evaluate("rerenderDisplay()")
        for sequence in range(2, 8):
            await click(host, "Generate frame")
            assert await frame(first, sequence) == await frame(second, sequence)
        await frame(slow, 1)
        snapshot = await host.evaluate("roomDisplaySnapshot(3)")
        assert snapshot == {"cause": None, "pending": 2, "dropped": 3}, snapshot

        await click(slow, "Resume reading")
        assert await frame(slow, 7) == await frame(second, 7)

        replacement = await invite(1)
        await ended(first, "Viewer replaced")
        await click(host, "Generate frame")
        assert await frame(replacement, 8) == await frame(second, 8)
        await ended(first, "Viewer replaced")
        await click(host, "Revoke viewer 3")
        await ended(slow, "Viewing revoked")
        await click(second, "Disconnect")
        await ended(second, "Viewer disconnected")
        await click(host, "Close room")
        await ended(replacement, "Host closed the room")

        # Reuse one mounted component after end, then while paused with visible pixels.
        assert await first.evaluate("rebindDisplay()")
        await wait_display("() => displayReads[0] === 0")
        await first.evaluate("sendDisplay({kind:'frame', frame:{sequence:4,column:3,row:0}})")
        await frame(first, 4)
        await click(first, "Pause reading")
        assert await first.evaluate("rebindDisplay()")
        await wait_display("() => displayReads[0] === 0")
        await click(first, "Pause reading")
        await first.evaluate("sendDisplay({kind:'frame', frame:{sequence:1,column:0,row:0}})")
        await wait_display("() => receivedDisplay === 'frame'")
        await expect(first.get_by_role("status")).to_have_text("No frame")
        assert await first.evaluate("displayReads") == [0]
        await click(first, "Resume reading")
        await frame(first, 1)
        await wait_display("() => displayReads[1] === 1")
        assert await first.evaluate("unmountDisplay()")
        await wait_display("() => window.displayDisconnected === 102")

    for page in context.pages:
        assert await page.evaluate("displayViolations") == []
    assert not violations, violations


async def run():
    with TemporaryDirectory(prefix="rete-room-display-") as directory:
        environment = {"NODE_ENV": "development", "HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
        files = await assets(directory, environment)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=environment, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update", "--disable-sync",
                      "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for gate_denial in (False, True):
                    context = await browser.new_context(
                        service_workers="block", viewport={"width": 320, "height": 800},
                    )
                    context.set_default_timeout(5_000)
                    try:
                        await asyncio.wait_for(exercise(context, files, gate_denial), 60)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: isolated room display across three Chrome viewer pages")
