"""Exercise terminal ownership and resume rules with a synthetic offline fixture."""
import asyncio
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://terminal-ownership.test"
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src 'self'; "
    "connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'"
)
HTML = """<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="/fixture-icon.svg"><div id="root"></div>
<script type="module" src="/fixture.js"></script>"""
ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>'
BUNDLE = r"""
import { build } from "vite";
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1], css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  plugins: [{
    name: "offline-terminal-dependencies", enforce: "pre",
    resolveId(id, importer) {
      // TerminalSession only reads the route. Keep tab actions and media workers out of this bundle.
      if (id === "./store" && importer?.endsWith("/src/lib/terminal.ts")) return "\0fixture:store";
      if (id === "./backend/web" || id === "./backend/tauri") return "\0fixture:backend";
    },
    load(id) {
      if (id === "\0fixture:store") return 'export const store = { get: () => ({ route: "auto" }) };';
      if (id === "\0fixture:backend") return `export const webBackend = () => ({ kind: "web", frame: null });
        export const tauriBackend = webBackend;`;
    },
  }],
  build: { write: false, modulePreload: false, rolldownOptions: {
    input: "tests/browser/terminal-ownership.js", output: { codeSplitting: false },
  } },
});
const [entry] = result.output;
if (result.output.length !== 1 || entry.type !== "chunk") throw new Error("Unexpected fixture bundle");
process.stdout.write(entry.code);
"""


async def exercise(context, bundle, lang):
    errors = []
    assets = {
        f"{ORIGIN}/": (HTML, "text/html"),
        f"{ORIGIN}/fixture.js": (bundle, "text/javascript"),
        f"{ORIGIN}/fixture-icon.svg": (ICON, "image/svg+xml"),
    }
    async def serve(route):
        request = route.request
        asset = assets.get(request.url) if request.method == "GET" else None
        if asset is None:
            errors.append("unexpected fixture request")
            await route.abort()
        else:
            body, content_type = asset
            await route.fulfill(body=body, content_type=content_type,
                                headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        errors.append("unexpected fixture socket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    await page.add_init_script("""window.fixtureViolations = [];
        addEventListener("securitypolicyviolation", e => fixtureViolations.push(e.violatedDirective));""")
    await page.goto(f"{ORIGIN}/")
    await page.wait_for_function("() => !!window.terminalOwnershipFixture")
    copy = await page.evaluate("(lang) => window.terminalOwnershipFixture.expectedCopy(lang)", lang)

    async def call(name, *args):
        return await page.evaluate(
            "([name, args]) => window.terminalOwnershipFixture[name](...args)", [name, list(args)]
        )

    async def status(text):
        await expect(panel.get_by_role("status")).to_contain_text(text)

    async def no_overflow():
        assert await page.evaluate("innerWidth === 320 && document.documentElement.scrollWidth <= 320")
        assert await panel.evaluate("(el) => el.scrollWidth <= el.clientWidth + 1")

    assert await call("prepare", lang, {"assigneeId": "assignee-" + "a" * 48}) is True
    await expect(page.locator("html")).to_have_attribute("lang", lang)
    panel = page.get_by_role("region", name=copy["title"])
    await expect(panel).to_be_visible()
    for label in ("assignee", "organization", "target", "generation"):
        await expect(panel).to_contain_text(copy[label])
    summary = panel.get_by_test_id("terminal-ownership-summary")
    rows = summary.locator("li")
    await expect(panel.get_by_role("status")).to_have_attribute("aria-live", "polite")
    await status(copy["approved"])
    await expect(rows).to_have_count(1)
    await expect(summary).to_contain_text(copy["approvedKind"])
    await no_overflow()

    token = await call("start")
    assert token and token["epoch"] == 1
    await status(copy["active"])
    await expect(rows).to_have_count(2)
    await expect(summary).to_contain_text(copy["startedKind"])
    assert await call("input", "ls -la") is True
    assert await call("output", "secret output") is True
    await expect(summary).not_to_contain_text("ls -la")
    await expect(summary).not_to_contain_text("secret output")
    assert await call("disconnect") is True
    await status(copy["disconnected"])
    assert await call("input", "stale input") is False
    assert await call("requestResume", {"assigneeId": "intruder"}) == {
        "ok": False, "reason": "assigneeMismatch"
    }
    await status(copy["disconnected"])

    assert (await call("requestResume"))["ok"] is True
    await status(copy["resuming"])
    assert await call("assign", "assignee-beta", 2) is True
    await status(copy["disconnected"])
    await expect(panel.get_by_test_id("terminal-owner-assignee")).to_have_text("assignee-beta")
    await expect(rows).to_have_count(3)
    assert await call("respond", True) == {"accepted": False, "reason": "stale"}
    await expect(rows).to_have_count(3)

    resumed = await call("requestResume", {"assigneeId": "assignee-beta", "approvalGeneration": 2})
    assert resumed["ok"] is True
    await status(copy["resuming"])
    assert await call("input", "before approval") is False
    accepted = await call("respond", True)
    assert accepted["accepted"] is True and accepted["resumed"] is True
    await status(copy["active"])
    await expect(rows).to_have_count(4)
    await expect(summary).to_contain_text(copy["resumedKind"])
    assert await call("input", "old window", True) is False
    assert await call("input", "new window") is True
    assert await call("terminate") is True
    await status(copy["terminated"])
    await expect(rows).to_have_count(5)
    await expect(summary).to_contain_text(copy["endedKind"])
    assert await call("input", "late input") is False
    assert await call("terminate") is False
    await expect(rows).to_have_count(5)

    for method, message in (("expire", "expired"), ("revoke", "revoked"), ("hostEnd", "hostEnded")):
        assert await call("prepare", lang) is True
        await status(copy["approved"])
        assert await call("start")
        assert await call("disconnect") is True
        assert (await call("requestResume"))["ok"] is True
        assert await call(method) is True
        await status(copy[message])
        await expect(rows).to_have_count(3)
        await expect(summary).to_contain_text(copy["endedKind"])
        assert await call("respond", True) == {"accepted": False, "reason": "stale"}
        await expect(rows).to_have_count(3)
        assert await call("input", "late") is False
        assert await call("output", "late") is False
        assert await call("requestResume") == {"ok": False, "reason": message}

    for scenario in ("expiry", True, "active", "mismatch", "pending", "grant", "dispose", "replacement", "activeDispose"):
        assert await call("prepare", lang) is True
        expiry = scenario == "expiry"
        pending = scenario in ("pending", "grant", "dispose", "replacement")
        attempts = 2 if expiry else 1
        assert await call("exerciseSession", scenario) == {
            "opens": 0 if pending else attempts,
            "inputs": 2 if expiry else int(scenario is True),
            "connects": attempts, "connected": 0 if pending else attempts,
            "staleIgnored": expiry, "freshOpens": 0,
            "disconnects": [] if scenario == "replacement" else list(range(1, attempts + 1)),
            "live": 0, "state": "closed", "sid": None, "failed": scenario not in ("dispose", "activeDispose"),
            "cleared": True, "ended": True,
        }, scenario
        if expiry:
            await status(copy["expired"])
            await expect(rows).to_have_count(3)

    assert await page.locator("input, textarea, select, form, [contenteditable]").count() == 0
    assert await page.evaluate("location.origin") == ORIGIN
    assert await page.evaluate("[localStorage.length, sessionStorage.length]") == [0, 0]
    assert not await page.evaluate("fixtureViolations")
    await no_overflow()
    assert not errors, errors

async def run():
    with TemporaryDirectory(prefix="rete-terminal-ownership-") as directory:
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
            raise RuntimeError("Could not bundle the synthetic terminal ownership fixture")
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
                        accept_downloads=False, viewport={"width": 320, "height": 800})
                    try:
                        await asyncio.wait_for(exercise(context, stdout.decode(), lang), 30)
                    finally:
                        await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: Korean and English terminal ownership, resume, and termination fixture")
