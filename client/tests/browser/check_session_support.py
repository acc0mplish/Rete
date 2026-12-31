"""Run the support-store fixture in an isolated browser with synthetic callbacks."""
import asyncio
from pathlib import Path
from tempfile import TemporaryDirectory

CLIENT = Path(__file__).resolve().parents[2]
ORIGIN = "https://rete-session-support.invalid"
BUNDLE = """
import { build } from "vite";
const { output } = await build({
  configFile: false, envFile: false, publicDir: false, logLevel: "error",
  cacheDir: process.argv[1],
  plugins: [{
    name: "support-store-fixture", enforce: "pre",
    resolveId(id, importer) {
      if (id === "virtual:support-fixture") return "\\0support-fixture";
      if (importer?.includes("/src/lib/") && id === "./api") return "\\0support-api";
      if (importer?.endsWith("/src/lib/store.ts") && id === "./tab-close") return "\\0support-tabs";
    },
    load(id) {
      if (id === "\\0support-api") return 'export const api = { kind: "web" };';
      if (id === "\\0support-tabs") return "export const tabsEnabled = () => true;";
      if (id === "\\0support-fixture") return `
        import { store } from "/src/lib/store.ts";
        import { exerciseSessionSupport } from "/tests/browser/session-support.js";
        window.runSupportFixture = () => exerciseSessionSupport(store, (value, message) => {
          if (!value) throw new Error(message);
        });
      `;
    },
  }],
  build: { assetsInlineLimit: () => true, write: false, rolldownOptions: {
    input: "virtual:support-fixture", output: { codeSplitting: false },
  } },
});
if (output.length !== 1 || output[0].type !== "chunk") throw Error("Unexpected fixture assets");
console.log(output[0].code);
"""


async def bundle():
    with TemporaryDirectory(prefix="rete-session-support-") as cache:
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", BUNDLE, cache, cwd=CLIENT,
            stdout=asyncio.subprocess.PIPE,
        )
        try:
            output, _ = await asyncio.wait_for(process.communicate(), 30)
            if process.returncode or not output:
                raise RuntimeError("Could not bundle session support fixture")
            return output
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()


async def main():
    from playwright.async_api import async_playwright

    script = await bundle()
    errors = []
    async with async_playwright() as playwright:
        browser = await playwright.chromium.launch(
            channel="chrome", headless=True,
            args=["--disable-background-networking", "--disable-component-update",
                  "--disable-sync", "--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND"],
        )
        try:
            context = await browser.new_context(service_workers="block")

            async def route_asset(route):
                url = route.request.url
                if route.request.method == "GET" and url in (ORIGIN + "/", ORIGIN + "/fixture.js"):
                    page = '<!doctype html><link rel="icon" href="data:,"><script type="module" src="/fixture.js"></script>'
                    await route.fulfill(
                        body=page if url.endswith("/") else script,
                        content_type="text/html" if url.endswith("/") else "text/javascript",
                        headers={"Content-Security-Policy": "default-src 'none'; script-src 'self'; "
                                 "img-src data:; connect-src 'none'"},
                    )
                else:
                    errors.append("Unexpected HTTP request")
                    await route.abort()

            async def reject_socket(socket):
                errors.append("Unexpected WebSocket")
                await socket.close()

            await context.route("**/*", route_asset)
            await context.route_web_socket("**/*", reject_socket)
            page = await context.new_page()
            page.on("pageerror", lambda error: errors.append(str(error)))
            await page.goto(ORIGIN + "/")
            await page.wait_for_function("typeof window.runSupportFixture === 'function'")
            await page.evaluate("window.runSupportFixture()")
            assert not errors, errors
        finally:
            await browser.close()
    print("Session support fixture passed")


if __name__ == "__main__":
    asyncio.run(main())
