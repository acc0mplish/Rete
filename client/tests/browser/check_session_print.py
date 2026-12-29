"""Exercise the opt-in PDF module in offline Chrome with a local synthetic PDF."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
BUNDLE = """
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  define: { "import.meta.env.VITE_RETE_LOCAL_PRINT": JSON.stringify("1") },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    rolldownOptions: {
      input: "tests/browser/session-print.js",
      output: { format: "iife", codeSplitting: false },
    },
  },
});
const files = (Array.isArray(result) ? result : [result]).flatMap(output => output.output);
const scripts = files.filter(file => file.type === "chunk");
const styles = files.filter(file => file.type === "asset" && file.fileName.endsWith(".css"));
if (scripts.length !== 1 || !scripts[0].isEntry || !styles.length) {
  throw new Error("Expected one fixture script and bundled panel styles");
}
process.stdout.write(JSON.stringify({ script: scripts[0].code, css: styles.map(file => String(file.source)).join("\\n") }));
"""
COPY = {
    "en": (
        "Session PDF queue", "Load PDF for review", "PDF ready for review.",
        "Release one copy", "Cancel PDF", "PDF cancelled.", "Retry PDF review",
        "Session PDF output is blocked by policy or unavailable.",
        "Could not prepare or release the PDF.", "One local PDF copy released.", "Synthetic PDF",
        "I agree to load this synthetic PDF for review.",
    ),
    "ko": (
        "세션 PDF 대기열", "검토할 PDF 불러오기", "PDF를 검토할 수 있습니다.",
        "사본 1개 만들기", "PDF 취소", "PDF를 취소했습니다.", "PDF 검토 다시 시도",
        "정책에 의해 차단되었거나 세션 PDF 출력을 사용할 수 없습니다.",
        "PDF를 준비하거나 사본을 만들지 못했습니다.", "로컬 PDF 사본 1개를 만들었습니다.", "합성 PDF",
        "검토를 위해 이 합성 PDF를 불러오는 데 동의합니다.",
    ),
}


async def exercise(context, assets, lang):
    page = await context.new_page()
    errors, requests = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("request", lambda request: requests.append(request.url))
    await page.set_content(
        '<!doctype html><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta http-equiv="Content-Security-Policy" '
        "content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'\">"
        '<div id="root"></div>'
    )
    await page.add_style_tag(content=assets["css"])
    await page.add_script_tag(content=assets["script"])

    title, load, ready, release, cancel, cancelled, retry, denied, failed, released, preview, consent = COPY[lang]
    panel = page.get_by_role("region", name=title)
    status = panel.get_by_role("status")
    checkbox = panel.get_by_role("checkbox", name=consent)

    def button(label):
        return panel.get_by_role("button", name=label, exact=True)

    async def audit():
        return await page.evaluate("window.sessionPrintFixture.audit()")

    async def fits():
        assert await panel.evaluate("""panel =>
            innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
            [panel, ...panel.querySelectorAll('button, label, p')].every(element => {
                const rect = element.getBoundingClientRect();
                return rect.left >= 0 && rect.right <= innerWidth &&
                    element.scrollWidth <= element.clientWidth;
            })""")

    async def start(label, count):
        await expect(checkbox).not_to_be_checked()
        await expect(button(label)).to_be_disabled()
        assert (await audit())["requests"] == count - 1
        await checkbox.check()
        await button(label).click()
        await expect(button(cancel)).to_be_visible()
        await expect(button(release)).to_have_count(0)
        await page.wait_for_function("count => window.sessionPrintFixture.audit().requests === count", arg=count)

    await expect(panel).to_have_attribute("lang", lang)
    await fits()
    await start(load, 1)
    await button(cancel).click()
    await expect(status).to_have_text(cancelled)

    await start(retry, 2)
    await page.evaluate("window.sessionPrintFixture.policy(false)")
    await expect(status).to_have_text(denied)
    await expect(checkbox).to_have_count(0)
    await expect(panel.get_by_role("button")).to_have_count(0)
    await fits()
    await page.evaluate("window.sessionPrintFixture.policy(true)")

    await start(load, 3)
    await page.evaluate("""() => {
        window.sessionPrintFixture.complete(0);
        window.sessionPrintFixture.complete(1);
    }""")
    await expect(button(cancel)).to_be_visible()
    await expect(button(release)).to_have_count(0)
    await page.evaluate("window.sessionPrintFixture.complete(2, false)")
    await expect(status).to_have_text(failed)
    assert (await audit())["copies"] == 0

    await start(retry, 4)
    await page.evaluate("window.sessionPrintFixture.complete(3)")
    await expect(status).to_have_text(ready)
    await page.evaluate("window.sessionPrintFixture.policy(false)")
    await expect(status).to_have_text(denied)
    await expect(button(release)).to_have_count(0)
    await page.evaluate("window.sessionPrintFixture.policy(true)")

    await start(load, 5)
    await page.evaluate("window.sessionPrintFixture.complete(4)")
    await expect(status).to_have_text(ready)
    await expect(panel.get_by_text(f"{preview} · {(await audit())['bytes']} B")).to_be_visible()
    assert (await audit())["copies"] == 0
    await fits()
    await button(release).click()
    await expect(status).to_have_text(released)
    await expect(panel.get_by_role("button")).to_have_count(0)
    await fits()
    result = await audit()
    assert result["copies"] == 1 and result["cleared"], result
    assert not requests and not errors, (requests, errors)


async def run():
    with TemporaryDirectory(prefix="rete-session-print-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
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
        if process.returncode or not stdout:
            raise RuntimeError("Could not bundle the synthetic print fixture")
        assets = json.loads(stdout)

        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                for lang, locale in (("en", "en-US"), ("ko", "ko-KR")):
                    context = await browser.new_context(
                        locale=locale, offline=True, service_workers="block",
                        viewport={"width": 320, "height": 800},
                    )
                    try:
                        context.set_default_timeout(5000)
                        await asyncio.wait_for(exercise(context, assets, lang), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: English and Korean PDF consent, late responses, policy, and one explicit local release")
