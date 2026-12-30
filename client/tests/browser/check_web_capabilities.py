"""Exercise the Web controller with in-memory assets and fixed synthetic peers."""

import argparse
import asyncio
import base64
import json
import os
from pathlib import Path

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

from playwright.async_api import async_playwright

from web_capability_cases import exercise

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://web-capability.fixture.invalid"
HTML = """<!doctype html><html lang="en"><meta charset="utf-8">
<link rel="icon" href="data:,"><main id="root"></main>
<script type="module" src="/fixture.js"></script></html>"""
BUNDLE = r"""
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { build, runnerImport } from 'vite';
const { module: profile } = await runnerImport(
  resolve('src/modules/build-profile.ts'), { envDir: false, server: { watch: null } }
);
const selection = profile.parseBuildSelection({});
const active = profile.activeRouteSpecs(selection);
const routes = '\0fixture-routes';
const encoder = '\0fixture-mic-encoder';
const { output } = await build({
  configFile: false, envDir: false, publicDir: false, logLevel: 'error',
  define: { 'import.meta.env.RETE_DESKTOP': 'false' },
  css: { postcss: { plugins: [] } },
  plugins: [react(), {
    name: 'fixture-module-routes',
    resolveId(id) { if (id === 'virtual:rete-module-routes') return routes; },
    load(id) {
      if (id !== routes) return;
      const rows = active.map(({ module, chunk, entry }) =>
        '{module:' + JSON.stringify(module) + ',chunk:' + JSON.stringify(chunk) +
        ',entry:' + JSON.stringify(entry) + ',load:()=>import(' +
        JSON.stringify('/src/modules/entries/' + entry + '.tsx') + ')}');
      return 'export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [], ACTIVE_MODULE_ROUTES = [' +
        rows.join(',') + '];';
    },
  }],
  worker: {
    plugins: () => [{
      name: 'fixture-worker-wire',
      resolveId(id) { if (id === 'virtual:rete-mic-encoder') return encoder; },
      load(id) {
        if (id === encoder) return 'export { MicEncoder } from "/src/lib/mic-encoder.ts";';
      },
      transform(code, id) {
        if (id.endsWith('/src/lib/console-worker.ts')) {
          return 'import "/tests/browser/web-capability-routing.js";\n' + code;
        }
      },
    }],
  },
  build: {
    write: false, target: 'es2023', modulePreload: false,
    rolldownOptions: {
      input: 'tests/browser/web-capability-context.js',
      output: { entryFileNames: 'fixture.js' },
    },
  },
});
process.stdout.write(JSON.stringify(Object.fromEntries(output.map(item => [
  '/' + item.fileName,
  Buffer.from(item.type === 'chunk' ? item.code : item.source).toString('base64'),
]))));
"""


async def bundle():
    env = {"PATH": os.environ.get("PATH", os.defpath)}
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, cwd=CLIENT, env=env,
        stdout=asyncio.subprocess.PIPE,
    )
    try:
        output, _ = await asyncio.wait_for(process.communicate(), 60)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    if process.returncode:
        raise RuntimeError("In-memory Vite bundle failed")
    assets = {ORIGIN + "/": (HTML, "text/html")}
    for path, encoded in json.loads(output).items():
        content_type = {
            ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm",
            ".webp": "image/webp", ".png": "image/png", ".svg": "image/svg+xml",
        }.get(Path(path).suffix, "application/octet-stream")
        assets[ORIGIN + path] = (base64.b64decode(encoded), content_type)
    return assets


async def run(chrome):
    assets = await bundle()
    unexpected = []
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            channel="chrome" if chrome else None,
            args=["--disable-background-networking", "--disable-component-update",
                  "--disable-sync", "--no-first-run", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        try:
            context = await browser.new_context(
                service_workers="block", locale="en-US", user_agent="Rete synthetic browser fixture",
            )

            async def route_asset(route):
                asset = assets.get(route.request.url)
                if not asset or route.request.method != "GET":
                    unexpected.append("unexpected resource request")
                    await route.abort()
                    return
                body, content_type = asset
                connect = "'self'" if route.request.url == ORIGIN + "/" else "'none'"
                await route.fulfill(body=body, content_type=content_type, headers={
                    "Content-Security-Policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; "
                    "worker-src 'self'; style-src 'self' 'unsafe-inline'; img-src data: 'self'; "
                    f"connect-src {connect}; base-uri 'none'; form-action 'none'",
                    "Permissions-Policy": "camera=(), microphone=(), gamepad=(), display-capture=(), "
                    "clipboard-read=(), clipboard-write=(), geolocation=()",
                })

            async def reject_socket(socket):
                unexpected.append("unexpected native WebSocket")
                await socket.close(code=1008)

            await context.route("**/*", route_asset)
            await context.route_web_socket("**/*", reject_socket)
            await context.add_init_script("""
                Object.defineProperty(navigator, 'platform', { value: 'Linux' });
                window.fixtureCspViolation = false;
                document.addEventListener('securitypolicyviolation', () => {
                  window.fixtureCspViolation = true;
                });
            """)
            page = await context.new_page()
            page.set_default_timeout(8_000)
            page.on("popup", lambda _: unexpected.append("unexpected popup"))
            page.on("pageerror", lambda error: unexpected.append(f"page error: {error}"))
            await page.goto(ORIGIN + "/")
            observations = await exercise(page)
            if await page.evaluate("window.fixtureCspViolation"):
                unexpected.append("content security policy violation")
            assert not unexpected, unexpected
            return observations
        finally:
            await browser.close()


def main():
    if not __debug__:
        raise SystemExit("Run without Python optimization")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", action="store_true", help="Use installed Chrome")
    for observation in asyncio.run(run(parser.parse_args().chrome)):
        print(observation)


if __name__ == "__main__":
    main()
