"""Run the real terminal entry and actions against offline Chrome fixture transport."""

import asyncio
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.async_api import async_playwright

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://terminal-open.invalid"
PAGE = '<!doctype html><link rel="icon" href="data:,"><script type="module" src="/fixture.js"></script>'
CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'none'"
BUNDLE = r"""
import { build } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
const entry = JSON.stringify(resolve("src/modules/entries/terminal.tsx"));
const result = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error", cacheDir: process.argv[1],
  define: { "import.meta.env.VITE_RETE_TABS": JSON.stringify("0") },
  css: { postcss: { plugins: [] } },
  plugins: [react(), {
    name: "offline-terminal-open", enforce: "pre",
    resolveId(id, importer) {
      if (id === "virtual:rete-module-routes") return "\0fixture:routes";
      if (id === "./backend/web" || id === "./backend/tauri") return "\0fixture:backend";
      if (id === "./session" && importer?.endsWith("/lib/actions.ts")) return "\0fixture:desktop";
      if (id.endsWith("/riv-module") || id.endsWith("/riv-module.ts")) return "\0fixture:riv";
    },
    load(id) {
      if (id === "\0fixture:routes") return `
        export const BUILD_PROFILE = "full", EXCLUDED_MODULE_IDS = [];
        export const routeControl = {};
        export const ACTIVE_MODULE_ROUTES = [{
          module: "terminal", load: async () => {
            await routeControl.beforeLoad();
            return import(${entry});
          },
        }];
      `;
      if (id === "\0fixture:backend") return `
        export const webBackend = () => ({ kind: "web", frame: null, transportEpoch: 1 });
        export const tauriBackend = webBackend;
      `;
      if (id === "\0fixture:desktop") return 'export class RemoteSession { constructor() { throw Error("Unexpected desktop session"); } }';
      if (id === "\0fixture:riv") return "export const rivBackend = Promise.resolve(null);";
    },
  }],
  build: { write: false, modulePreload: false, rolldownOptions: {
    input: "tests/browser/terminal-open.js", output: { entryFileNames: "fixture.js" },
  } },
});
process.stdout.write(JSON.stringify(Object.fromEntries(result.output.map((item) => [
  "/" + item.fileName, [
    item.type === "chunk" ? "text/javascript" : "text/css",
    item.type === "chunk" ? item.code : String(item.source),
  ],
]))));
"""


async def bundle(directory, env):
    process = await asyncio.create_subprocess_exec(
        "node", "--input-type=module", "--eval", BUNDLE, directory,
        cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
    )
    try:
        stdout, _ = await asyncio.wait_for(process.communicate(), 30)
        assert process.returncode == 0 and stdout, "Offline fixture bundle failed"
        return json.loads(stdout)
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def exercise(context, files):
    failures = []
    files["/"] = ("text/html", PAGE)

    async def serve(route):
        path = route.request.url.removeprefix(ORIGIN)
        asset = files.get(path) if route.request.method == "GET" else None
        if asset is None:
            failures.append("unexpected request")
            await route.abort()
            return
        content_type, body = asset
        await route.fulfill(body=body, content_type=content_type, headers={"Content-Security-Policy": CSP})

    async def reject_socket(socket):
        failures.append("unexpected socket")
        await socket.close()

    await context.route("**/*", serve)
    await context.route_web_socket("**/*", reject_socket)
    page = await context.new_page()
    page.on("pageerror", lambda error: failures.append(str(error)))
    await page.add_init_script("""
        window.fixtureViolations = [];
        addEventListener("securitypolicyviolation", event => fixtureViolations.push(event.violatedDirective));
    """)
    await page.goto(f"{ORIGIN}/")
    await page.wait_for_function("typeof runTerminalOpenFixture === 'function'")
    scenarios = await page.evaluate("runTerminalOpenFixture()")
    assert scenarios == [
        "missing", "denied", "excluded", "loadFailure", "policyChanged", "login", "target", "owner", "expiry",
        "cancelImport", "cancelConnect", "transport", "offline", "operatorRefusal", "wrongToken", "lateOwner", "success", "personal",
    ]
    assert await page.evaluate("[localStorage.length, sessionStorage.length]") == [0, 0]
    assert not await page.evaluate("fixtureViolations")
    assert not failures, failures


async def run():
    with TemporaryDirectory(prefix="rete-terminal-open-") as directory:
        env = dict.fromkeys(("HOME", "USERPROFILE", "TMPDIR"), directory)
        env["PATH"] = os.environ.get("PATH", os.defpath)
        files = await bundle(directory, env)
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(
                channel="chrome", env=env, timeout=5000,
                args=["--disable-background-networking", "--disable-component-update",
                      "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
            )
            try:
                context = await browser.new_context(offline=True, service_workers="block", accept_downloads=False)
                try:
                    await asyncio.wait_for(exercise(context, files), 30)
                finally:
                    await context.close()
            finally:
                await browser.close()


if __name__ == "__main__":
    asyncio.run(run())
    print("PASS: terminal action, managed assignment, and personal terminal fixture")
