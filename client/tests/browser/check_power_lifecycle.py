"""Manually verify MAC assertion lifetimes using the opt-in Rust test driver."""

import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import re
import sys
from tempfile import TemporaryDirectory

from check_session_power import BUNDLE, CLIENT

TEST = "host::power::session_hold::platform_tests::temporary_hold_driver"
TIMEOUT = 5
CAPTURE = asyncio.subprocess.PIPE
DISCARD = asyncio.subprocess.DEVNULL


async def capture(*args, **kwargs):
    process = await asyncio.create_subprocess_exec(*args, stdout=CAPTURE, stderr=DISCARD, **kwargs)
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
        if process.returncode:
            raise RuntimeError(f"{Path(args[0]).name} exited unsuccessfully")
        return stdout
    finally:
        await kill(process)


async def kill(process):
    if process.returncode is None:
        try:
            process.kill()
        except ProcessLookupError:
            pass
    await asyncio.wait_for(process.wait(), TIMEOUT)


class Driver:
    def __init__(self, process):
        self.process = process
        self.lock = asyncio.Lock()
        self.terminal = False

    async def expect_marker(self, expected):
        async def read_marker():
            while line := await self.process.stdout.readline():
                if line.startswith(b"RETE_HOLD "):
                    return line
            return b""

        marker = await asyncio.wait_for(read_marker(), TIMEOUT)
        if marker != f"RETE_HOLD {expected}\n".encode():
            raise RuntimeError(f"Driver did not acknowledge {expected}")

    async def command(self, command, marker):
        async with self.lock:
            self.process.stdin.write(f"{command}\n".encode())
            await asyncio.wait_for(self.process.stdin.drain(), TIMEOUT)
            await self.expect_marker(marker)

    async def acquire(self, _source):
        await self.command("acquire", "HELD")

    async def release(self, _source):
        if not self.terminal:
            await self.command("release", "RELEASED")


@asynccontextmanager
async def driver(executable):
    process = await asyncio.create_subprocess_exec(
        executable, TEST, "--ignored", "--exact", "--nocapture",
        env={**os.environ, "RETE_TEST_SYNTHETIC_HOLD": "1"},
        stdin=CAPTURE, stdout=CAPTURE, stderr=DISCARD,
    )
    instance = Driver(process)
    try:
        await instance.expect_marker("READY")
        yield instance
    finally:
        process.stdin.close()
        await kill(process)


async def check_count(host, expected, stage):
    snapshot = await capture("/usr/bin/pmset", "-g", "assertions")
    if b"Listed by owning process:" not in snapshot:
        raise RuntimeError("pmset output lacks the owning-process section")
    record = re.compile(
        rb'^\s*pid\s+' + str(host.process.pid).encode()
        + rb'\([^\r\n]*?\):[^\r\n]*?\sPreventUserIdleSystemSleep\s+named:\s+'
        + rb'"Rete: a remote terminal is open"(?:\s|$)'
    )
    count = sum(record.match(line) is not None for line in snapshot.splitlines())
    if count != expected:
        raise RuntimeError(f"{stage}: expected {expected} matching assertions, found {count}")
    print(f"{stage}: {count}", flush=True)


async def exercise(browser, bundle, host, finish):
    from playwright.async_api import expect

    context = await browser.new_context(offline=True, service_workers="block", locale="en-US")
    try:
        page = await context.new_page()
        page.set_default_timeout(TIMEOUT * 1000)
        errors = []
        page.on("pageerror", lambda _: errors.append(True))
        await page.expose_binding("acquireTestHold", host.acquire)
        await page.expose_binding("releaseTestHold", host.release)
        await page.set_content(
            '<!doctype html><html lang="en"><meta charset="utf-8">'
            '<meta http-equiv="Content-Security-Policy" '
            "content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'\">"
            '<div id="root"></div>'
        )
        await page.add_script_tag(content=bundle)
        panel = page.get_by_role("region", name="Remote host power")
        status = panel.get_by_role("status")
        request = panel.get_by_role("button", name="Hold sleep for this session")
        consent = page.get_by_role("button", name="Allow synthetic session hold")
        await expect(request).to_be_disabled()
        await host.command("acquire", "BLOCKED")
        await check_count(host, 0, f"{finish} denied baseline")

        async def hold():
            await request.click()
            await expect(status).to_contain_text("Sleep hold active for this session.")

        await consent.click()
        await host.command("allow", "ALLOWED")
        await check_count(host, 0, f"{finish} consent alone")
        await hold()
        await check_count(host, 1, f"{finish} held")
        if finish == "end":
            await panel.get_by_role("button", name="Release my sleep hold").click()
            await expect(request).to_be_enabled()
            await check_count(host, 0, "released")
            await hold()
            await check_count(host, 1, "held before deny")
            await host.command("deny", "DENIED")
            await check_count(host, 0, "synchronous deny")
            await page.get_by_role("button", name="Revoke synthetic consent").click()
            await expect(status).to_have_text("Host sleep hold access was revoked.")
            await expect(request).to_be_disabled()
            await host.command("acquire", "BLOCKED")
            await check_count(host, 0, "denied reacquire")
            await consent.click()
            await host.command("allow", "ALLOWED")
            await hold()
            await check_count(host, 1, "held before end")
            await host.command("end", "ENDED")
        else:
            await kill(host.process)
        await check_count(host, 0, f"after {finish}")
        host.terminal = True
        await page.evaluate("window.disconnectSyntheticSession()")
        await expect(status).to_have_text("Host session disconnected.")
        await expect(panel.get_by_role("button")).to_have_count(0)
        if errors:
            raise RuntimeError("Unexpected JavaScript error in lifecycle fixture")
    finally:
        await context.close()


async def run(executable):
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-power-lifecycle-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        source = BUNDLE.replace("tests/browser/session-power.js", "tests/browser/power-lifecycle.js")
        bundle = (await capture(
            "node", "--input-type=module", "--eval", source, directory, cwd=CLIENT, env=env,
        )).decode()
        if not bundle:
            raise RuntimeError("Empty browser fixture")
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=TIMEOUT * 1000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for finish in ("end", "process death"):
                    async with driver(executable) as host:
                        await asyncio.wait_for(exercise(browser, bundle, host, finish), 90)
            finally:
                await browser.close()


if __name__ == "__main__":
    if not __debug__ or sys.platform != "darwin" or len(sys.argv) != 2:
        sys.exit("Usage on macOS with unoptimized Python: check_power_lifecycle.py TEST_EXECUTABLE")
    asyncio.run(run(str(Path(sys.argv[1]).resolve())))
    print("PASS: synthetic session hold lifecycle")
