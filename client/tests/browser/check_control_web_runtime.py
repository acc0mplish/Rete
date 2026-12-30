"""Run the Controller Web compatibility fixture with an in-memory bundle and no server."""

import argparse
import os
import asyncio
import json
from pathlib import Path

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")

from playwright.async_api import async_playwright

from control_web_runtime_cases import CASES, exercise

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://control-web-runtime.invalid"
WORKER = "console-worker.js"
CSP = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'none'; img-src data:"
HTML = """<!doctype html><meta charset="utf-8">
<link rel="icon" href="data:,"><main></main><script type="module" src="/fixture.js"></script>"""
BUILD = r"""
import { resolve } from "node:path";
import { build } from "vite";

const socketMock = `
globalThis.WebSocket = class FixtureWebSocket {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;

  constructor(url) {
    if (url !== self.location.origin.replace(/^https:/, "wss:") + "/ws") {
      throw new Error("Unexpected console endpoint");
    }
    this.wire = new BroadcastChannel("control-web-runtime");
    this.wire.onmessage = ({ data }) => {
      if (data.type === "inbound" && this.readyState === FixtureWebSocket.OPEN) {
        this.onmessage({ data: data.frame });
      }
    };
    queueMicrotask(() => {
      this.readyState = FixtureWebSocket.OPEN;
      this.onopen();
      this.onmessage({ data: JSON.stringify({ type: "server", state: { state: "connected" } }) });
    });
  }

  send(frame) {
    this.wire.postMessage({ type: "outbound", frame });
  }

  close() {
    this.readyState = 3;
    this.wire.postMessage({ type: "outbound", frame: "unexpected socket close" });
    this.wire.close();
    queueMicrotask(() => this.onclose());
  }
};
`;

const workerBoundary = () => ({
  name: "fixture-worker-socket",
  resolveId(id) {
    if (id === "virtual:rete-mic-encoder") return resolve("src/lib/mic-encoder.ts");
  },
  transform(source, id) {
    if (id === resolve("src/lib/console-worker.ts")) return socketMock + source;
  },
});
const moduleRoutes = {
  name: "fixture-module-routes",
  resolveId(id) {
    if (id === "virtual:rete-module-routes") return "\0" + id;
  },
  load(id) {
    if (id === "\0virtual:rete-module-routes") {
      return 'export const BUILD_PROFILE = "base", EXCLUDED_MODULE_IDS = [], ACTIVE_MODULE_ROUTES = [];';
    }
  },
};
const { output } = await build({
  configFile: false, envDir: false, publicDir: false, logLevel: "silent", base: "./",
  define: { "import.meta.env.RETE_DESKTOP": false },
  plugins: [moduleRoutes],
  oxc: { jsx: { runtime: "automatic" } },
  css: { postcss: { plugins: [] } },
  worker: {
    format: "es", plugins: () => [workerBoundary()],
    rolldownOptions: {
      external: ["node:module"],
      output: { entryFileNames: "[name].js", codeSplitting: false },
    },
  },
  build: {
    target: "es2023", write: false, modulePreload: false,
    rolldownOptions: {
      input: "tests/browser/control-web-runtime.js",
      output: { entryFileNames: "fixture.js", codeSplitting: false },
    },
  },
});
console.log(JSON.stringify(Object.fromEntries(output.filter(
  (item) => item.fileName === "fixture.js" || item.fileName === "console-worker.js"
).map((item) => [item.fileName, item.type === "chunk" ? item.code : String(item.source)]))));
"""


async def bundle_fixture():
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUILD,
        cwd=CLIENT, stdout=asyncio.subprocess.PIPE,
    )
    stdout, _ = await process.communicate()
    if process.returncode != 0:
        raise RuntimeError("Fixture bundle failed")
    bundle = json.loads(stdout)
    if set(bundle) != {"fixture.js", WORKER} or "control-web-runtime" not in bundle[WORKER]:
        raise RuntimeError("Expected the instrumented production console worker")
    return bundle


async def run_case(browser, assets, case):
    unexpected = []
    workers = []
    context = await browser.new_context(service_workers="block")
    try:
        async def restrict(route):
            asset = assets.get(route.request.url)
            if route.request.method == "GET" and asset:
                content_type, body = asset
                await route.fulfill(content_type=content_type, body=body, headers={
                    "Content-Security-Policy": CSP,
                    "Permissions-Policy": "clipboard-read=(), clipboard-write=(), camera=(), microphone=()",
                })
            else:
                unexpected.append("Unmocked HTTP request")
                await route.abort()

        async def reject_socket(socket):
            unexpected.append("Native WebSocket")
            await socket.close()

        await context.route("**/*", restrict)
        await context.route_web_socket("**/*", reject_socket)
        page = await context.new_page()
        page.set_default_timeout(5000)
        page.on("pageerror", lambda error: unexpected.append(str(error)))
        page.on("worker", lambda worker: workers.append(worker.url))
        await page.clock.install(time=0)
        await page.clock.pause_at(60_000)
        await page.goto(ORIGIN + "/")
        await asyncio.wait_for(exercise(page, case), timeout=15)
        assert workers == [ORIGIN + "/" + WORKER], workers
    finally:
        await context.close()
        if unexpected:
            raise AssertionError(unexpected)


async def main(chrome):
    bundle = await bundle_fixture()
    assets = {ORIGIN + "/": ("text/html", HTML)}
    assets.update({f"{ORIGIN}/{name}": ("text/javascript", body) for name, body in bundle.items()})
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            executable_path=chrome, channel=None if chrome else "chrome",
            args=[
                "--disable-background-networking", "--disable-component-update",
                "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND",
            ],
        )
        try:
            for case in CASES:
                await run_case(browser, assets, case)
        finally:
            await browser.close()
    print(f"PASS: {len(CASES)} synthetic Controller Web compatibility scenarios")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--chrome", metavar="PATH", help="Chrome executable (default: Playwright chrome channel)")
    asyncio.run(main(parser.parse_args().chrome))
