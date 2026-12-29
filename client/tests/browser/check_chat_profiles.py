"""Exercise optional chat from prebuilt desktop Vite artifacts in isolated Chrome."""

if not __debug__:
    raise RuntimeError("Assertions required. Run Python without -O or -OO.")

import argparse
import asyncio
import json
import mimetypes
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from playwright.async_api import async_playwright, expect

ORIGIN = "https://chat-profiles.invalid"
DRIVER = "tests/browser/chat-profiles.js"
PEER = "globalThis.chatProfilePeer"
BROKER = "globalThis.chatProfileBroker"
CSP = ("default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
       "frame-src 'self'; form-action 'none'; base-uri 'none'")
DENIALS = (
    ("includedInBuild", False),
    ("enabled", False),
    ("organizationAllows", False),
    ("tier", "other"),
    ("localSupportsChat", False),
    ("remoteSupportsChat", False),
    ("approved", False),
)


async def send(frame, body):
    await frame.locator("textarea").fill(body)
    await frame.locator('button[type="submit"]').click()


async def ready(frames):
    for frame, language in zip(frames, ("en", "ko"), strict=True):
        panel = frame.locator(f".session-chat[lang={language}]")
        await expect(panel).to_be_visible()
        await expect(panel.locator("textarea")).to_have_value("")
        await expect(panel.get_by_role("log").locator("li")).to_have_count(0)
        assert await panel.evaluate("element => getComputedStyle(element).display") == "grid"


async def blocked(frames, generations=None):
    for index, frame in enumerate(frames):
        if generations is not None:
            await frame.wait_for_function(
                f"generation => {PEER}.state().generation > generation", arg=generations[index],
            )
        await expect(frame.locator(".session-chat, textarea, [role=log]")).to_have_count(0)
        state = await frame.evaluate(f"{PEER}.state()")
        assert not state["available"] and state["messages"] == [], state
        assert not await frame.evaluate(f"{PEER}.send('Blocked synthetic message')")
        assert await frame.evaluate("localStorage.length + sessionStorage.length") == 0


async def seed_conversation(frames):
    host, controller = frames
    await send(host, "Synthetic host question")
    await expect(controller.get_by_role("log").locator("li p")).to_have_text(["Synthetic host question"])
    await send(controller, "Synthetic controller reply")
    for frame, directions in zip(frames, (["sent", "received"], ["received", "sent"]), strict=True):
        await expect(frame.get_by_role("log").locator("li p")).to_have_text([
            "Synthetic host question", "Synthetic controller reply",
        ])
        assert await frame.evaluate(f"{PEER}.state().messages.map(message => message.direction)") == directions
        await frame.locator("textarea").fill("Synthetic draft to discard")
    return [await frame.evaluate(f"{PEER}.state().generation") for frame in frames]


async def check_peers(page):
    await page.wait_for_function(f"{BROKER}?.ready() === true")
    roles = ("host", "controller")
    frames = [page.frame(url=f"{ORIGIN}/{role}") for role in roles]
    assert all(frames)

    async def connect(options=None):
        await page.evaluate(f"options => {BROKER}.connect(options)", options or {})

    for actor, role in zip(frames, roles, strict=True):
        for field, value in DENIALS:
            initial = {field: value} if field == "approved" else {"access": {field: value}}
            await connect({role: initial})
            await blocked(frames)

            await connect()
            await ready(frames)
            generations = await seed_conversation(frames)
            if field == "approved":
                await actor.evaluate(f"{PEER}.approve(false)")
            else:
                await actor.evaluate(f"patch => {PEER}.setAccess(patch)", {field: value})
            await blocked(frames, generations)

            # A policy change cannot revive a port after advertised approval is withdrawn.
            await actor.evaluate(f"() => {{ {PEER}.setAccess({{}}); {PEER}.approve(true); }}")
            await blocked(frames, generations)

    await connect()
    await ready(frames)
    generations = await seed_conversation(frames)
    await frames[1].evaluate(f"{PEER}.leaveTarget()")
    await blocked(frames, generations)

    await connect({"controller": {"target": "replacement-host"}})
    await blocked(frames)
    await connect({"controller": {"target": "replacement-host"}, "host": {"account": "replacement-host"}})
    await ready(frames)
    await seed_conversation(frames)


async def exercise(browser, directory, enabled):
    manifest = json.loads((directory / ".vite/manifest.json").read_text(encoding="utf-8"))
    driver = manifest[DRIVER]
    assert driver["isEntry"]
    script = "/" + driver["file"]
    styles = "".join(f'<link rel="stylesheet" href="/{name}">' for name in driver.get("css", []))
    html = (f'<!doctype html><meta charset="utf-8">{styles}'
            f'<main id="root"></main><script type="module" src="{script}"></script>')
    assets = {"/" + path.relative_to(directory).as_posix(): path
              for path in directory.rglob("*") if path.is_file()}
    context = await browser.new_context(
        service_workers="block", offline=True, viewport={"width": 640, "height": 900},
    )
    context.set_default_timeout(5000)
    errors = []

    async def serve(route):
        url = urlsplit(route.request.url)
        origin = f"{url.scheme}://{url.netloc}"
        if origin == ORIGIN and route.request.method == "GET":
            if url.path in ("/", "/host", "/controller"):
                await route.fulfill(body=html, content_type="text/html", headers={"Content-Security-Policy": CSP})
                return
            if url.path == "/favicon.ico":
                await route.fulfill(status=204)
                return
            if url.path in assets:
                mime = "text/javascript" if url.path.endswith(".js") else mimetypes.guess_type(url.path)[0]
                await route.fulfill(path=assets[url.path], content_type=mime)
                return
        errors.append(f"Unexpected request {route.request.method} {route.request.url}")
        await route.abort()

    async def reject_socket(socket):
        errors.append("Unexpected WebSocket")
        await socket.close()

    try:
        await context.route("**/*", serve)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        await page.goto(ORIGIN + "/")
        await page.wait_for_function("typeof globalThis.chatProfileEnabled === 'boolean'")
        assert await page.evaluate("globalThis.chatProfileEnabled") is enabled
        if enabled:
            await check_peers(page)
        else:
            assert len(page.frames) == 1
            await expect(page.locator(".session-chat")).to_have_count(0)
        assert not errors, errors
    finally:
        await context.close()


async def run(root):
    with TemporaryDirectory(prefix="rete-chat-chrome-") as directory:
        env = {"HOME": directory, "USERPROFILE": directory, "TMPDIR": directory,
               "PATH": os.environ.get("PATH", os.defpath)}
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(channel="chrome", env=env, args=[
                "--disable-background-networking", "--disable-component-update", "--disable-sync",
                "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            ])
            try:
                for profile in ("disabled", "enabled"):
                    await asyncio.wait_for(exercise(browser, root / profile, profile == "enabled"), 120)
            finally:
                await browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("artifact_root", type=Path)
    asyncio.run(run(parser.parse_args().artifact_root.resolve()))
