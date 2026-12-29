"""Exercise PRD-478 in a 320px Korean console with synthetic HTTP responses."""

import asyncio
import json
import os
from contextlib import suppress
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

from check_trust_expiry import CLIENT, TIMEOUT_MS, VITE_SERVER

AUDIT_SERVER = (
    VITE_SERVER.replace("trust-expiry.js", "audit-export.js")
    .replace("  oxc:", '  define: { __RETE_MANAGEMENT_PREVIEW__: "false" },\n  oxc:')
    .replace("script-src 'self';", "script-src 'self'; connect-src 'self';")
)
DEVICE = "fixture-device"
NEIGHBOR = "fixture-neighbor"
PREVIEW = "/api/management/audit-preview"
EXPORT = "/api/management/audit-export"

async def exercise(context, origin):
    failures, requests, downloads, issued = [], [], [], []
    export_outcome = "match"
    static = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}

    async def restrict(route):
        request = route.request
        if request.method == "GET" and request.url in static:
            await route.continue_()
            return
        if request.method != "POST" or request.url not in {origin + PREVIEW, origin + EXPORT}:
            failures.append(f"Unexpected request {request.method} {request.url}")
            await route.abort()
            return
        path = request.url.removeprefix(origin)
        body = request.post_data_json
        requests.append((path, body))
        assert request.headers["x-rete-scope-revision"] == "fixture-scope"
        assert request.headers["content-type"] == "application/json"
        assert request.headers["origin"] == origin
        if path == PREVIEW:
            assert set(body) == {"id", "generation", "from", "until"}
            assert body["until"] - body["from"] == 86_400_000
            rows = [dict(source="device", sequence=1, receivedAt=body["from"], timestamp=0,
                         event=7, module="ui.branding", reason=6)]
            issued.append({"previewId": f"00000000-0000-4000-8000-{len(issued) + 1:012d}", "rows": rows})
            await route.fulfill(json=issued[-1])
        else:
            assert body == {"previewId": issued[-1]["previewId"]}
            rows = issued[-1]["rows"]
            if export_outcome == "changed":
                rows = [{**rows[0], "reason": 7}]
            if export_outcome == "unauthenticated":
                await route.fulfill(status=401)
            else:
                await route.fulfill(json={"version": 1, "rows": rows})

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    page.on("download", lambda download: downloads.append(download))
    await page.add_init_script("""window.auditUrls = {created: [], revoked: []};
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = blob => {
        const url = create(blob);
        auditUrls.created.push(url);
        return url;
      };
      URL.revokeObjectURL = url => {
        auditUrls.revoked.push(url);
        revoke(url);
      };""")
    await page.clock.install()
    await page.goto(f"{origin}/#/manage/clients/{DEVICE}")
    dialog = page.get_by_role("dialog", name="클라이언트 상세")
    detail = dialog.get_by_test_id("detail")
    panel = dialog.get_by_role("region", name="기기 감사 내보내기")
    load, rows, save = (panel.get_by_test_id(name) for name in ("audit-preview-load", "audit-preview-rows", "audit-export-download"))
    await expect(detail.get_by_role("heading", name=DEVICE, exact=True)).to_be_visible()

    async def render(**options):
        await page.evaluate("options => window.auditFixture.render(options)", options)
        await page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")

    async def wait_for_predicate(predicate):
        async with asyncio.timeout(TIMEOUT_MS / 1000):
            while not await page.evaluate(predicate):
                await asyncio.sleep(0.02)

    for options in ({}, {"supported": "true"}, {"supported": True, "role": "viewer"}):
        await render(**options)
        await expect(load).to_have_count(0)
        assert requests == []
    await render(supported=True)
    await expect(load).to_be_visible()
    await expect(save).to_have_count(0)
    assert requests == []

    async def preview(device=DEVICE, generation=2):
        count = len(requests)
        await load.click()
        await expect(rows.locator("li")).to_have_count(1)
        assert len(requests) == count + 1
        path, body = requests[-1]
        assert (path, body["id"], body["generation"]) == (PREVIEW, device, generation)
        await expect(rows.locator("dd")).to_have_text([str(value) for value in issued[-1]["rows"][0].values()])
        await expect(save).to_be_enabled()

    await preview()
    assert await panel.evaluate("""element => {
      const dialog = element.closest("dialog");
      return innerWidth === 320 && element.getBoundingClientRect().right <= 321 &&
        element.scrollWidth <= element.clientWidth + 1 && dialog.scrollWidth <= dialog.clientWidth + 1;
    }""")
    async with page.expect_download() as event:
        await save.click()
    download = await event.value
    assert download.suggested_filename == "device-audit.json"
    assert json.loads((await download.path()).read_text()) == {"version": 1, "rows": issued[-1]["rows"]}
    await expect(save).to_have_count(0)
    await wait_for_predicate("() => auditUrls.revoked.length === 1")
    assert await page.evaluate("auditUrls.created[0] === auditUrls.revoked[0]")
    export_outcome = "changed"
    await preview()
    await save.click()
    await expect(panel.get_by_role("alert")).to_contain_text("내보낼 수 없습니다")
    await expect(rows).to_have_count(0)
    await expect(save).to_have_count(0)
    await preview()
    await page.clock.fast_forward(300_001)
    await expect(panel.get_by_role("alert")).to_contain_text("만료")
    await expect(save).to_have_count(0)
    await preview()
    await render(supported=True, revision="fixture-new-session")
    await expect(save).to_have_count(0)
    await preview()
    await render(supported=True, revision="fixture-new-session", nextGeneration=3)
    await expect(save).to_have_count(0)
    await preview(generation=3)
    export_outcome = "match"
    await page.evaluate("auditFixture.holdExport()")
    await save.click()
    await wait_for_predicate("() => auditFixture.exportHeld()")
    await expect(save).to_be_disabled()
    await page.evaluate("(id) => { location.hash = '#/manage/clients/' + id; }", NEIGHBOR)
    await expect(detail.get_by_role("heading", name=NEIGHBOR, exact=True)).to_be_visible()
    await expect(rows).to_have_count(0)
    await page.evaluate("auditFixture.releaseExport()")
    await preview(NEIGHBOR, 3)
    export_outcome = "unauthenticated"
    await save.click()
    await expect(page).to_have_url(origin + "/#/manage/login")
    await expect(panel).to_have_count(0)
    assert len(downloads) == 1
    assert await page.evaluate("auditUrls.created.length") == 1
    assert not failures, failures

async def run():
    with TemporaryDirectory(prefix="rete-audit-export-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", AUDIT_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
                )
                try:
                    context = await browser.new_context(
                        viewport={"width": 320, "height": 800}, locale="ko-KR", service_workers="block", accept_downloads=True,
                    )
                    try:
                        await asyncio.wait_for(exercise(context, f"http://127.0.0.1:{port}"), 45)
                    finally:
                        await context.close()
                finally:
                    await browser.close()
        finally:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()

if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: PRD-478 scoped preview and confirmed export in isolated Chrome")
