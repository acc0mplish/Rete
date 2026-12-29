"""Check the opt-in synthetic serial UI in isolated 320px Chrome."""
import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-serial-fixture.invalid"
CSP = "default-src 'none'; script-src 'self'; style-src 'self'"
PAGE = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/fixture.css">
<div id="root"></div><script type="module" src="/fixture.js"></script>"""
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1],
  logLevel: "error", css: { postcss: { plugins: [] } },
  define: { "import.meta.env.VITE_RETE_USB_SERIAL_PREVIEW": '"1"' },
  oxc: { jsx: { runtime: "automatic" } },
  build: { write: false, modulePreload: false, cssCodeSplit: false, assetsInlineLimit: 0,
    rolldownOptions: {
      input: "tests/browser/serial-preview.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map(file => [
  "/" + file.fileName, String(file.type === "chunk" ? file.code : file.source),
]))));
"""
COPY = {
    "en-US": dict(
        title="Synthetic serial preview", device="Allowed device: synthetic serial instrument",
        unsupported="Unsupported devices", storage="Storage devices are blocked",
        attach="Connect synthetic instrument", approve="Confirm this connection",
        unplug="Unplug instrument", revoke="Revoke approval", pending="Awaiting approval",
        active="Instrument connected", disconnected="Instrument disconnected",
        revoked="Approval revoked", denied="Blocked by policy",
        sample="Send synthetic sample", stale="Send stale sample", policy="Toggle policy",
        replace="Replace session", session="Active session",
    ),
    "ko-KR": dict(
        title="합성 직렬 미리보기", device="허용 장치: 합성 직렬 계측기",
        unsupported="지원하지 않는 장치", storage="저장 장치 차단됨",
        attach="합성 계측기 연결", approve="이 연결 확인",
        unplug="계측기 분리", revoke="승인 회수", pending="승인 대기",
        active="계측기 연결됨", disconnected="계측기 분리됨",
        revoked="승인 회수됨", denied="정책으로 차단됨",
        sample="합성 표본 보내기", stale="이전 표본 보내기", policy="정책 전환",
        replace="세션 교체", session="활성 세션",
    ),
}


async def bundle(directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode != 0 or not stdout:
        raise RuntimeError("Could not bundle the serial preview fixture")
    assets = json.loads(stdout)
    assert set(assets) == {"/fixture.css", "/fixture.js"}
    return {
        ORIGIN + "/": ("text/html", PAGE),
        ORIGIN + "/fixture.css": ("text/css", assets["/fixture.css"]),
        ORIGIN + "/fixture.js": ("text/javascript", assets["/fixture.js"]),
    }


async def exercise(context, assets, locale):
    remaining = dict(assets)
    violations = []

    async def serve(route):
        asset = remaining.pop(route.request.url, None) if route.request.method == "GET" else None
        if asset is None:
            violations.append(route.request.url)
            await route.abort()
            return
        mime, body = asset
        await route.fulfill(body=body, headers={
            "Content-Type": f"{mime}; charset=utf-8", "Content-Security-Policy": CSP,
            "Cache-Control": "no-store",
        })

    async def reject_socket(socket):
        violations.append(socket.url)
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: violations.append(str(error)))
    await page.goto(ORIGIN + "/")
    labels = COPY[locale]
    panel = page.get_by_role("region", name=labels["title"])
    status = panel.get_by_role("status")

    def button(key):
        return page.get_by_role("button", name=labels[key], exact=True)

    async def check_status(key, sample=""):
        await expect(status).to_have_text(labels[key] + sample)

    async def connect():
        await button("attach").click()
        await check_status("pending")
        await button("sample").click()
        await check_status("pending")
        await button("approve").click()
        await check_status("active")

    await expect(panel).to_have_attribute("lang", locale[:2])
    await expect(panel.get_by_text(labels["device"], exact=True)).to_be_visible()
    await panel.locator("summary").click()
    await expect(panel.get_by_text(labels["storage"], exact=True)).to_be_visible()
    await expect(panel.get_by_role("listitem")).to_have_count(7)
    await check_status("disconnected")
    await connect()
    await button("sample").click()
    await check_status("active", " · 1.234 V")
    assert await panel.evaluate("""panel =>
      innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
      getComputedStyle(panel).getPropertyValue("--klic-component-block-color-text").trim() !== "" &&
      [panel, ...panel.querySelectorAll("button, summary, li")].every(
        element => element.scrollWidth <= element.clientWidth &&
          element.getBoundingClientRect().right <= innerWidth
      )""")
    await button("unplug").click()
    await check_status("disconnected")
    await expect(page.get_by_text(labels["session"] + " 1", exact=True)).to_be_visible()
    await button("attach").click()
    await check_status("pending")
    await button("stale").click()
    await button("approve").click()
    await button("stale").click()
    await check_status("active")
    await button("sample").click()
    await check_status("active", " · 1.234 V")
    await button("revoke").click()
    await button("stale").click()
    await check_status("revoked")
    await expect(button("approve")).to_have_count(0)
    await button("unplug").click()
    await connect()
    await button("sample").click()
    await check_status("active", " · 1.234 V")
    await button("policy").click()
    await check_status("denied")
    await button("policy").click()
    await check_status("revoked")
    await button("unplug").click()
    await connect()
    await button("sample").click()
    await check_status("active", " · 1.234 V")
    await button("replace").click()
    await check_status("disconnected")
    await expect(page.get_by_text(labels["session"] + " 2", exact=True)).to_be_visible()
    assert not remaining and not violations, (remaining.keys(), violations)


async def run():
    with TemporaryDirectory(prefix="rete-serial-preview-") as directory:
        env = {"HOME": directory, "TMPDIR": directory, "PATH": os.environ.get("PATH", os.defpath)}
        assets = await bundle(directory, env)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for locale in COPY:
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block",
                        viewport={"width": 320, "height": 800},
                    )
                    context.set_default_timeout(5000)
                    try:
                        await asyncio.wait_for(exercise(context, assets, locale), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: offline English and Korean synthetic serial preview at 320px")
