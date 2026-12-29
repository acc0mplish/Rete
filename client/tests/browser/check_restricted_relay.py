"""Run with python3 -B client/tests/browser/check_restricted_relay.py < diagnostics."""

import asyncio
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from restricted_relays import parse

CLIENT = Path(__file__).resolve().parents[2]
CAUSES = ("dns", "udp", "trust", "version")
WAIT_MS = 5_000
ASSETS = {"/fixture.js", "/fixture.css"}
VITE_SERVER = """
import { build, createServer } from 'vite';

const common = { configFile: false, envDir: false, publicDir: false, logLevel: 'silent' };
const bundle = await build({
    ...common,
    build: {
        write: false, minify: false, modulePreload: false, cssCodeSplit: false,
        rolldownOptions: {
            input: 'tests/browser/restricted-relay.js',
            output: { entryFileNames: 'fixture.js', assetFileNames: 'fixture[extname]' },
        },
    },
});
const outputs = bundle.output;
if (outputs.length !== 2) throw new Error('Unexpected fixture bundle size');
const assets = new Map(outputs.map((item) => [
    '/' + item.fileName, item.type === 'chunk' ? item.code : item.source,
]));
if (!assets.has('/fixture.js') || !assets.has('/fixture.css')) {
    throw new Error('Unexpected fixture bundle names');
}
assets.set('/', '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,">' +
    '<link rel="stylesheet" ' +
    'href="/fixture.css"><main></main><script type="module" src="/fixture.js"></script>');
const server = await createServer({
    ...common, appType: 'custom', cacheDir: process.argv[1], optimizeDeps: { noDiscovery: true },
    server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false, ws: false, watch: null },
    plugins: [{ name: 'restricted-relay-fixture', configureServer(vite) {
        vite.middlewares.use((req, res) => {
            const host = '127.0.0.1:' + vite.httpServer.address().port;
            if (req.headers.host !== host || req.method !== 'GET' ||
                req.headers.authorization || req.headers.cookie || !assets.has(req.url)) {
                res.writeHead(403).end();
                return;
            }
            const type = { '/': 'text/html', '/fixture.js': 'text/javascript',
                '/fixture.css': 'text/css' }[req.url];
            res.writeHead(200, {
                'Content-Type': type + '; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff',
                'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), usb=()',
                'Content-Security-Policy': "default-src 'none'; script-src 'self'; " +
                    "style-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; " +
                    "frame-ancestors 'none'; sandbox allow-scripts allow-same-origin",
            }).end(assets.get(req.url));
        });
    } }],
});
await server.listen();
console.log(server.httpServer.address().port);
"""

async def stop_server(process):
    if process.returncode is None:
        try:
            process.terminate()
            await asyncio.wait_for(process.wait(), 3)
        except ProcessLookupError:
            pass
        except TimeoutError:
            try:
                process.kill()
            except ProcessLookupError:
                pass
            await asyncio.wait_for(process.wait(), 3)


async def verify_cases(page, problems):
    await page.wait_for_function("() => !!window.relayFixture")
    counts = dict.fromkeys(CAUSES, 0)
    guide = page.locator("main > details")
    summary = guide.locator("summary")
    for zoom in (1, 2):
        for lang in ("ko", "en"):
            for web in (True, False):
                for cause in CAUSES:
                    await page.evaluate(
                        "(args) => relayFixture.render(...args)",
                        [problems[cause], lang, web, zoom],
                    )
                    if await guide.get_attribute("open") is not None:
                        raise RuntimeError("Expected collapsed guide")
                    await summary.click()
                    if not await page.evaluate(
                        "(args) => relayFixture.verify(...args)", [cause, lang, web, zoom]
                    ):
                        raise RuntimeError("Unexpected relay guidance")
                    await page.evaluate("(args) => relayFixture.render(...args)",
                                        [None, lang, web, zoom])
                    if await guide.count() or await page.locator("main").text_content() != "":
                        raise RuntimeError("Relay guidance persisted after recovery")
                    counts[cause] += 1
    return counts


async def exercise(context, origin, problems):
    pending = {origin + "/", *(origin + path for path in ASSETS)}
    violations = []
    page_errors = []

    async def restrict(route):
        url = route.request.url
        if route.request.method == "GET" and url in pending:
            pending.remove(url)
            response = await route.fetch(max_redirects=0, max_retries=0, timeout=WAIT_MS)
            try:
                if response.status == 200:
                    await route.fulfill(response=response)
                    return
            finally:
                await response.dispose()
        violations.append(True)
        await route.abort()

    async def reject_socket(route):
        violations.append(True)
        await route.close(code=1008)

    await context.route("**/*", restrict)
    await context.route_web_socket("**/*", reject_socket)
    context.set_default_timeout(WAIT_MS)
    page = await context.new_page()
    page.on("pageerror", lambda _error: page_errors.append(True))
    await page.goto(origin + "/", timeout=WAIT_MS)
    counts = await verify_cases(page, problems)
    if pending or violations or page_errors or page.url != origin + "/" or await context.cookies():
        raise RuntimeError("Unexpected browser activity")
    return counts


async def run(problems):
    from playwright.async_api import async_playwright

    with TemporaryDirectory(prefix="rete-restricted-relay-") as directory:
        root = Path(directory)
        env = {"PATH": os.environ.get("PATH", os.defpath), "HOME": directory,
               "USERPROFILE": directory, "TMPDIR": directory}
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "--eval", VITE_SERVER, str(root / "cache"),
            cwd=CLIENT, env=env, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            port_line = await asyncio.wait_for(process.stdout.readline(), 15)
            port = int(port_line)
            if not 0 < port < 65536:
                raise RuntimeError("Invalid local port")
            async with async_playwright() as playwright:
                context = await playwright.chromium.launch_persistent_context(
                    str(root / "chrome"), channel="chrome", headless=True, env=env,
                    service_workers="block", viewport={"width": 320, "height": 800},
                    timeout=WAIT_MS, args=[
                        "--disable-background-networking", "--disable-component-update",
                        "--disable-sync", "--no-proxy-server",
                        "--host-resolver-rules=MAP * ~NOTFOUND",
                        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
                    ],
                )
                try:
                    return await asyncio.wait_for(
                        exercise(context, f"http://127.0.0.1:{port}", problems), 40
                    )
                finally:
                    await asyncio.wait_for(context.close(), 5)
        finally:
            await stop_server(process)


def main():
    try:
        lines = [sys.stdin.buffer.readline(4098) for _ in CAUSES]
        if any(len(line) > 4097 for line in lines) or sys.stdin.buffer.read(1):
            raise ValueError("Invalid fixture input length")
        problems = parse([line.decode("utf-8") for line in lines])
        counts = asyncio.run(run(problems))
    except (Exception, KeyboardInterrupt):
        print("FAIL: restricted relay browser fixture", file=sys.stderr)
        return 1
    print(" ".join(f"{cause}={counts[cause]}" for cause in CAUSES))
    return 0


if __name__ == "__main__":
    sys.exit(main())
