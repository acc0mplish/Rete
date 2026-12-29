"""Build both stylus variants and exercise receiving-canvas ink in isolated Chrome."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "http://stylus-ink.test"
CSP = "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'none'"
HTML = """<!doctype html>
<meta charset="utf-8">
<title>Synthetic stylus ink</title>
<link rel="icon" href="data:,">
<div id="surface" style="width:100px;height:80px" aria-label="Synthetic stylus surface"></div>
<canvas id="ink" width="160" height="120" aria-label="Synthetic ink canvas"></canvas>
<script type="module" src="/ENTRY"></script>
"""
VITE_BUNDLES = """
import { build } from "vite";

const bundles = [];
for (const enabled of [false, true]) {
  const { output } = await build({
    configFile: false, envFile: false, publicDir: false, cacheDir: process.argv[1], logLevel: "silent",
    define: { "import.meta.env.VITE_RETE_STYLUS_SYNTHETIC": JSON.stringify(enabled ? "1" : "0") },
    build: { write: false, target: "es2023",
      rolldownOptions: { input: "tests/browser/stylus-ink.js" } },
  });
  const chunks = output.filter((item) => item.type === "chunk");
  const entry = chunks.find((chunk) => chunk.isEntry);
  if (!entry || entry.dynamicImports.length !== Number(enabled)) {
    throw new Error("Unexpected stylus ink entry imports");
  }
  const modules = chunks.flatMap((chunk) => Object.keys(chunk.modules));
  for (const path of [
    "modules/entries/stylus.ts", "lib/stylus-ink.ts", "lib/stylus.ts",
    "lib/stylus-session.ts", "lib/stylus-channel.ts", "lib/stylus-receiver.ts",
    "lib/stylus-cursor.ts",
  ]) {
    if (modules.some((id) => id.endsWith("/src/" + path)) !== enabled) {
      throw new Error("Unexpected stylus ink module inclusion: " + path);
    }
  }
  bundles.push({ entry: entry.fileName,
    scripts: Object.fromEntries(chunks.map((chunk) => ["/" + chunk.fileName, chunk.code])) });
}
process.stdout.write(JSON.stringify(bundles));
"""


async def build_bundles(directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", VITE_BUNDLES, directory,
        env=env, cwd=CLIENT, stdout=asyncio.subprocess.PIPE,
    )
    try:
        raw, _ = await asyncio.wait_for(process.communicate(), 30)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    assert process.returncode == 0 and raw, "Vite stylus ink build failed"
    bundles = json.loads(raw)
    assert len(bundles) == 2
    return bundles


async def exercise(browser, bundle, enabled):
    context = await browser.new_context(service_workers="block", offline=True)
    context.set_default_timeout(5_000)
    errors = []

    async def serve(route):
        request = route.request
        if request.method == "GET" and request.url == ORIGIN + "/":
            await route.fulfill(content_type="text/html", body=HTML.replace("ENTRY", bundle["entry"]),
                                headers={"Content-Security-Policy": CSP})
        elif (request.method == "GET" and request.url.startswith(ORIGIN + "/")
              and request.url[len(ORIGIN):] in bundle["scripts"]):
            await route.fulfill(content_type="text/javascript",
                                body=bundle["scripts"][request.url[len(ORIGIN):]])
        else:
            errors.append(request.url)
            await route.abort()

    async def reject_socket(socket):
        errors.append(socket.url)
        await socket.close()

    try:
        await context.route("**/*", serve)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        await page.goto(ORIGIN + "/")
        if enabled:
            await page.wait_for_function("typeof globalThis.checkStylusInk === 'function'")
            assert await page.evaluate("globalThis.checkStylusInk()") == "stylus ink checked"
        else:
            assert await page.evaluate("typeof globalThis.checkStylusInk === 'undefined'")
        assert not errors, errors
    finally:
        await context.close()


async def run():
    with TemporaryDirectory(prefix="rete-stylus-ink-") as directory:
        env = {key: directory for key in ("HOME", "USERPROFILE", "TMPDIR")}
        env["PATH"] = os.environ.get("PATH", os.defpath)
        bundles = await build_bundles(directory, env)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", headless=True, env=env, timeout=5_000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
                      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
            )
            try:
                for enabled, bundle in zip((False, True), bundles):
                    await asyncio.wait_for(exercise(browser, bundle, enabled), 20)
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: stylus ink pressure curve, erasure, revocation and build exclusion")
