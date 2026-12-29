"""Check the scoped device audit search in offline 320px Chrome."""

import asyncio
import json
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.async_api import async_playwright, expect
from check_audit_categories import check_categories
CLIENT = Path(__file__).resolve().parents[2]
PREVIEW = "/api/management/audit-preview"
EXPORT = "/api/management/audit-export"
ASSETS = ("/", "/fixture.js", "/fixture.css", "/fixture.webp", "/favicon.svg")
SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";
globalThis.fetch = () => { throw new Error("Network access disabled"); };
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } },
  define: { __RETE_MANAGEMENT_PREVIEW__: "false" },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: {
      input: "tests/browser/audit-row-search.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map(item => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
const expected = ["/fixture.js", "/fixture.css", "/fixture.webp"];
if (files.size !== expected.length || !expected.every(path => files.has(path))) {
  throw new Error("Unexpected audit fixture assets");
}
files.set("/", '<!doctype html><html lang="ko"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/fixture.css">' +
  '</head><body><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>');
files.set("/favicon.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">' +
  '<rect width="16" height="16" rx="3" fill="#2641b9"/></svg>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css",
  "/favicon.svg": "image/svg+xml", "/fixture.webp": "image/webp" };
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !files.has(req.url)) return res.writeHead(403).end();
  res.writeHead(200, {
    "Content-Type": types[req.url], "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self'; connect-src 'self'; form-action 'none'; base-uri 'none'",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""
async def exercise(context, origin):
    failures, requests, issued = [], [], []
    outcome, device, generation, scope = "rows", "fixture-device", 2, "fixture-scope"
    async def restrict(route):
        request = route.request
        if request.method == "GET" and request.url in {origin + path for path in ASSETS}:
            await route.continue_()
            return
        assert request.method == "POST" and request.url in {origin + PREVIEW, origin + EXPORT}
        assert request.headers["x-rete-scope-revision"] == scope
        assert request.headers["origin"] == origin
        path, body = request.url.removeprefix(origin), request.post_data_json
        requests.append(path)
        if path == EXPORT:
            assert body == {"previewId": issued[-1]["previewId"]}
            await route.fulfill(json={"version": 1, "rows": issued[-1]["rows"]})
            return
        assert set(body) == {"id", "generation", "from", "until"}
        assert (body["id"], body["generation"], body["until"] - body["from"]) == (device, generation, 86_400_000)
        if outcome == "denied":
            await route.fulfill(status=403)
            return
        rows = [
            dict(source="device", sequence=seq, receivedAt=body["from"], timestamp=0,
                 event=event, module=module, reason=reason)
            for seq, event, module, reason in [(1, 7, "ui.branding", 6), (2, 7, "ui.branding", 7), (3, 9, "", 255)]
        ] if outcome != "empty" else []
        if outcome == "invalid":
            rows[0]["summary"] = "forbidden-fixture-body"
        issued.append({"previewId": f"00000000-0000-4000-8000-{len(issued) + 1:012d}", "rows": rows})
        await route.fulfill(json=issued[-1])
    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()
    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.clock.install()
    await page.goto(f"{origin}/#/manage/clients/{device}")
    panel = page.get_by_role("region", name="기기 감사 내보내기")
    load = panel.get_by_test_id("audit-preview-load")
    save = panel.get_by_test_id("audit-export-download")
    rows = panel.get_by_test_id("audit-preview-rows")
    event, module, reason = (panel.get_by_role("combobox", name=name, exact=True) for name in ("유형", "모듈", "사유"))
    async def preview():
        await load.click()
        await expect(rows.locator("li")).to_have_count(3)
        for select in (event, module, reason):
            await expect(select).to_have_value("*")
    async def cleared():
        await expect(rows).to_have_count(0)
        await expect(panel.get_by_role("combobox")).to_have_count(0)
        await expect(save).to_have_count(0)
    await preview()
    assert await rows.locator("li").first.locator("dt").all_text_contents() == [
        "출처", "순번", "수신 시각 (ms)", "기록 시각", "이벤트제품 사용 권한 오류", "모듈", "사유",
    ]
    await event.select_option("7")
    await module.select_option("")
    await expect(panel.get_by_text("미리보기 전체 3건 · 필터 결과 0건", exact=False)).to_be_visible()
    await expect(panel.get_by_text("필터에 맞는 감사 기록이 없습니다.", exact=False)).to_be_visible()
    await module.select_option("ui.branding")
    await reason.select_option("7")
    await expect(rows.locator("li")).to_have_count(1)
    await expect(rows.locator("li dd").nth(1)).to_have_text("2")
    assert requests == [PREVIEW]
    assert await panel.evaluate("""element => {
      const dialog = element.closest("dialog");
      return innerWidth === 320 && element.getBoundingClientRect().right <= 321 &&
        [element, dialog].every(node => node.scrollWidth <= node.clientWidth + 1) &&
        [...element.querySelectorAll("select")].every(node => node.getBoundingClientRect().right <= 321);
    }""")
    await expect(panel.get_by_text("JSON에는 승인된 미리보기 전체가 포함됩니다.", exact=False)).to_be_visible()
    async with page.expect_download() as event_download:
        await save.click()
    assert json.loads((await (await event_download.value).path()).read_text()) == {"version": 1, "rows": issued[-1]["rows"]}

    await preview()
    await reason.select_option("6")
    await preview()
    await event.select_option("7")
    await page.clock.fast_forward(300_001)
    await expect(panel.get_by_role("alert")).to_contain_text("만료")
    await cleared()
    for options in ({"revision": "new-session"}, {"revision": "new-session", "scopeRevision": "new-scope"},
                    {"revision": "new-session", "scopeRevision": "new-scope", "generation": 3}):
        await preview()
        await event.select_option("7")
        await page.evaluate("options => auditRowFixture.render(options)", options)
        await cleared()
        if scope != options.get("scopeRevision", scope):
            await expect(page).to_have_url(f"{origin}/#/manage/clients")
            await page.evaluate("id => auditRowFixture.open(id)", device)
        scope, generation = options.get("scopeRevision", scope), options.get("generation", generation)
        await expect(load).to_be_visible()
        await cleared()
    await preview()
    await reason.select_option("6")
    device = "fixture-neighbor"
    await page.evaluate("id => auditRowFixture.open(id)", device)
    await expect(load).to_be_visible()
    await cleared()
    await preview()
    outcome = "empty"
    await load.click()
    await expect(panel.get_by_text("미리보기 전체 0건 · 필터 결과 0건", exact=False)).to_be_visible()
    outcome = "invalid"
    await load.click()
    await expect(panel.get_by_role("alert")).to_contain_text("감사 기록을 조회할 수 없습니다.")
    await cleared()
    outcome = "rows"
    await preview()
    await reason.select_option("7")
    outcome = "denied"
    async with page.expect_response(origin + PREVIEW):
        await load.click()
    await cleared()
    assert requests == [PREVIEW, EXPORT] + [PREVIEW] * 11
    assert not failures, failures
async def run():
    with TemporaryDirectory(prefix="rete-audit-row-search-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec("node", "--input-type=module", "--eval", SERVER, directory,
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE)
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), 30))
            async with async_playwright() as playwright, asyncio.timeout(45):
                browser = await playwright.chromium.launch(channel="chrome", env=env,
                    args=["--disable-background-networking", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"])
                try:
                    for check in (exercise, check_categories):
                        context = await browser.new_context(viewport={"width": 320, "height": 800},
                            locale="ko-KR", service_workers="block", accept_downloads=True)
                        await check(context, f"http://127.0.0.1:{port}")
                        await context.close()
                finally:
                    await browser.close()
        finally:
            with suppress(ProcessLookupError):
                process.kill()
            await process.wait()
if __name__ == "__main__":
    asyncio.run(run())
