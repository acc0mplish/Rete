"""Check private relay address paste in an isolated 320px Chrome context."""

import asyncio
import os
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright, expect


CLIENT = Path(__file__).resolve().parents[2]
TIMEOUT_MS = 5_000
VITE_SERVER = r"""
import { createServer } from "node:http";
import { build } from "vite";

const result = await build({
  configFile: false, envFile: false, publicDir: false,
  cacheDir: process.argv[1], logLevel: "error",
  css: { postcss: { plugins: [] } },
  oxc: { jsx: { runtime: "automatic" } },
  build: {
    write: false, modulePreload: false, cssCodeSplit: false,
    assetsInlineLimit: () => true,
    rolldownOptions: {
      input: "tests/browser/private-relay-input.js",
      output: { codeSplitting: false, entryFileNames: "fixture.js", assetFileNames: "fixture[extname]" },
    },
  },
});
const files = new Map(result.output.map((item) => [
  "/" + item.fileName, item.type === "chunk" ? item.code : item.source,
]));
if (!files.has("/fixture.js") || !files.has("/fixture.css")) throw new Error("Missing private relay fixture bundle");
files.set("/", '<!doctype html><html><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<link rel="icon" href="data:,"><link rel="stylesheet" href="/fixture.css">' +
  '<div id="root" class="rete-ms" style="overflow: auto"></div>' +
  '<script type="module" src="/fixture.js"></script>');
const types = { "/": "text/html", "/fixture.js": "text/javascript", "/fixture.css": "text/css" };
const server = createServer((req, res) => {
  if (req.method !== "GET" || req.headers.host !== "127.0.0.1:" + server.address().port ||
      req.headers.cookie || req.headers.authorization || !Object.hasOwn(types, req.url)) {
    return res.writeHead(403).end();
  }
  res.writeHead(200, {
    "Content-Type": types[req.url] + "; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Security-Policy": "default-src 'none'; script-src 'self'; " +
      "style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'",
  }).end(files.get(req.url));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
"""


MESSAGES = {
    "ko-KR": {
        "overlay": "직접 확인한 Tailscale 경로",
        "hint": "별도로 확인한 주소를 호스트:포트 형식으로 입력하세요. IPv6는 [IPv6]:포트 형식입니다. 입력값은 저장하지 않으며 접속도 시도하지 않습니다.",
        "same": "호스트 표기와 UDP 포트가 일치합니다. Tailscale 경로와 Rete 신뢰·권한은 확인되지 않았습니다.",
        "url_parts": "사용자 이름과 비밀번호, 경로, 쿼리, 프래그먼트를 빼고 host:port 또는 [IPv6]:port만 입력하세요.",
    },
    "en-US": {
        "overlay": "Tailscale path you verified yourself",
        "hint": "Enter host:port or [IPv6]:port. Rete does not save the address or connect to it.",
        "same": "The host and UDP port match. The Tailscale path, Rete trust, and permissions remain unverified.",
        "url_parts": "Enter only host:port or [IPv6]:port. Remove any credentials, path, query, or fragment.",
    },
}


async def exercise(context, origin, messages):
    allowed = {origin + path for path in ("/", "/fixture.js", "/fixture.css")}
    failures = []

    async def restrict(route):
        if route.request.method == "GET" and route.request.url in allowed:
            await route.continue_()
        else:
            failures.append("Unexpected HTTP request")
            await route.abort()

    async def reject_socket(socket):
        failures.append("Unexpected WebSocket")
        await socket.close()

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(TIMEOUT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""window.policyViolations = [];
        addEventListener("securitypolicyviolation", (event) => {
          policyViolations.push(event.violatedDirective);
        });""")

    await page.goto(origin + "/")
    panel = page.locator("details.private-relay-check")
    summary = panel.locator("summary")
    overlay = panel.get_by_label(messages["overlay"], exact=True)
    address = panel.get_by_test_id("relay-match-input")
    result = panel.get_by_test_id("relay-match-result")

    await summary.click()
    await expect(overlay).to_have_value("unknown")
    await expect(address).to_have_count(0)
    await overlay.select_option("direct")
    await expect(result).to_have_text(messages["hint"])
    await address.fill("saved-relay.invalid:41641")
    await expect(result).to_have_text(messages["same"])

    pasted = ("https://fixture-user:fixture-password@pasted-relay.invalid:41641"
              "/fixture-path?token=fixture-query#fixture-fragment")
    await address.focus()
    canceled = await address.evaluate("""(input, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      return !input.dispatchEvent(new ClipboardEvent("paste", {
        clipboardData, bubbles: true, cancelable: true, composed: true,
      }));
    }""", pasted)
    assert canceled, "Paste event was not canceled"
    await expect(address).to_have_value("")
    await expect(result).to_have_text(messages["url_parts"])
    for part in ("fixture-user", "fixture-password", "pasted-relay.invalid",
                 "fixture-path", "fixture-query", "fixture-fragment"):
        assert not await page.evaluate("""(part) =>
          document.body.textContent.includes(part) ||
          [...document.querySelectorAll("input")].some(input => input.value.includes(part))
        """, part), "Pasted URL content was echoed"
    assert await page.evaluate("""() => {
      const root = document.getElementById("root");
      return innerWidth === 320 && document.documentElement.scrollWidth <= innerWidth &&
        root.scrollWidth <= root.clientWidth;
    }"""), "Private relay check overflows the 320px viewport"

    await address.fill("SAVED-RELAY.INVALID:41641")
    await expect(result).to_have_text(messages["same"])
    await panel.get_by_test_id("relay-match-clear").click()
    await expect(address).to_have_value("")
    await expect(result).to_have_text(messages["hint"])

    await address.fill("saved-relay.invalid:41641")
    await summary.click()
    await expect(address).to_have_count(0)
    await summary.click()
    await expect(overlay).to_have_value("unknown")
    await expect(address).to_have_count(0)
    await overlay.select_option("direct")
    await expect(address).to_have_value("")
    await expect(result).to_have_text(messages["hint"])
    assert await page.evaluate("window.policyViolations") == []
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-private-relay-input-") as directory:
        environment = {name: directory for name in ("HOME", "USERPROFILE", "TMPDIR")}
        environment["PATH"] = os.environ.get("PATH", os.defpath)
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, directory,
            cwd=CLIENT, env=environment, stdout=asyncio.subprocess.PIPE,
        )
        try:
            port = int(await asyncio.wait_for(process.stdout.readline(), timeout=30))
            async with async_playwright() as playwright:
                browser = await playwright.chromium.launch(
                    channel="chrome", headless=True, env=environment, timeout=TIMEOUT_MS,
                    args=["--disable-background-networking", "--disable-component-update",
                          "--disable-sync", "--no-proxy-server",
                          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
                )
                try:
                    for locale, messages in MESSAGES.items():
                        context = await browser.new_context(
                            locale=locale, service_workers="block", reduced_motion="reduce",
                            viewport={"width": 320, "height": 800},
                        )
                        try:
                            await asyncio.wait_for(
                                exercise(context, f"http://127.0.0.1:{port}", messages), 30,
                            )
                        finally:
                            await context.close()
                finally:
                    await browser.close()
        finally:
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            await process.wait()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: 320px Korean and English private relay paste, recovery, and reset")
