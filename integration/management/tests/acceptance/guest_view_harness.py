"""Playwright interception and private stdio transport for the synthetic guest view."""

import asyncio
from contextlib import asynccontextmanager
import json
from pathlib import Path

from guest_view_liveness import Broker

ORIGIN = "https://rete-room-guest-fixture.invalid"
API = ORIGIN + "/api/guest-view"
DENIED = {"status": "denied"}
ACTIONS = {"join", "frame", "leave", "input", "device", "terminal"}
DRIVER = Path(__file__).with_name("guest_view_driver.mjs")
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "connect-src 'self'; worker-src 'none'; img-src data:; base-uri 'none'; form-action 'none'"
)


class Driver(Broker):
    def __init__(self, process):
        self.process = process
        self.lock = asyncio.Lock()
        self.ready = {}
        self.assets = {}
        self.tabs = {}
        super().__init__()

    async def read(self, timeout):
        line = await asyncio.wait_for(self.process.stdout.readline(), timeout)
        if not line:
            raise RuntimeError("guest-view driver exited without a reply; see Node stderr")
        return json.loads(line)

    async def call(self, op, **values):
        async with self.lock:
            self.process.stdin.write(json.dumps({"op": op, **values}).encode() + b"\n")
            await asyncio.wait_for(self.process.stdin.drain(), 5)
            reply = await self.read(10)
            assert set(reply) == {"value"}, "invalid driver reply"
            value = reply["value"]
            target = self.observe(op, values, value)
        if target:
            await self.invalidate(*target)
        return value

    async def prepare(self):
        self.ready = await self.read(60)
        assert self.ready["ready"] is True and self.ready["origin"] == ORIGIN
        assert self.ready["entry"] in self.ready["assets"]
        for path in self.ready["assets"]:
            assert path.startswith("/") and all(
                char.isascii() and (char.isalnum() or char in "/-_.") for char in path
            )
            assert ".." not in path and "//" not in path
            self.assets[ORIGIN + path] = await self.call("asset", path=path)
        assert self.ready["styles"] and all(ORIGIN + path in self.assets for path in self.ready["styles"])


@asynccontextmanager
async def run_driver(cache):
    process = await asyncio.create_subprocess_exec(
        "node", str(DRIVER), stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.PIPE, limit=8 * 1024 * 1024, cwd=cache,
    )
    driver = Driver(process)
    try:
        await driver.prepare()
        yield driver
    finally:
        process.stdin.close()
        try:
            code = await asyncio.wait_for(process.wait(), 5)
        except TimeoutError:
            process.kill()
            await process.wait()
            raise
    assert code == 0, f"guest-view driver exited with {code}"


def validate_dto(action, dto):
    if dto == DENIED:
        return
    if action == "frame":
        assert set(dto) == {"status", "sequence", "column", "row"} and dto["status"] == "frame"
        assert all(type(dto[key]) is int for key in ("sequence", "column", "row"))
        assert dto["sequence"] >= 1 and 0 <= dto["column"] < 6 and 0 <= dto["row"] < 4
    else:
        assert action in {"join", "leave"}
        assert dto == {"status": {"join": "joined", "leave": "left"}[action]}


class RouteFixture:
    def __init__(self, driver, role, lang):
        self.driver = driver
        self.role = role
        self.lang = lang
        self.events = []
        self.errors = []
        self.invited = False
        self.hold = False
        self.held = asyncio.Event()
        self.release = asyncio.Event()
        self.delivered = asyncio.Event()

    async def install(self, context):
        context.set_default_timeout(5000)
        await context.expose_binding("reteGuestCurrent", self.current)
        if self.role == "guest":
            await self.driver.connect(context)
        await context.route("**/*", self.route)
        await context.route_web_socket("**/*", self.reject_socket)

    async def current(self, source, expected, sequence, challenge):
        page = source["page"]
        tab = self.driver.tabs.get(page)
        if (self.role != "guest" or tab is None or source["frame"] != page.main_frame
                or page.url != ORIGIN + "/guest" or type(expected) is not int
                or type(sequence) is not int or sequence < 0 or not isinstance(challenge, str)
                or len(challenge) != 36):
            return False
        return await self.driver.call("current", role=self.role, tab=tab, expected=expected,
                                      sequence=sequence, challenge=challenge)

    async def reject_socket(self, socket):
        self.errors.append("unexpected WebSocket")
        await socket.close()

    def page_error(self, _error):
        self.errors.append("unexpected page error")

    def document(self, url):
        head = f"<!doctype html><html lang='{self.lang}'><meta charset='utf-8'><link rel='icon' href='data:,'>"
        if url == ORIGIN + "/" and self.role == "guest":
            link = '<a href="/guest">Open guest view</a>' if self.invited else ""
            return head + link
        if url == ORIGIN + "/guest":
            styles = "".join(f'<link rel="stylesheet" href="{path}">' for path in self.driver.ready["styles"])
            entry = self.driver.ready["entry"]
            if self.role == "guest" and self.invited:
                head += f'<meta name="guest-revision" content="{self.invited}">'
                self.invited = False
            return (
                f'{head}<meta name="viewport" content="width=device-width, initial-scale=1">'
                f'{styles}<div id="root"></div><script type="module" src="{entry}"></script>'
            )
        return None

    async def route(self, route):
        try:
            await self.fulfill(route)
        except Exception as error:
            self.errors.append(f"interceptor rejected a request ({type(error).__name__})")
            await route.abort()

    async def fulfill(self, route):
        request = route.request
        headers = await request.all_headers()
        assert not {"cookie", "authorization", "proxy-authorization"} & headers.keys()
        url = request.url
        if request.method == "GET":
            if request.is_navigation_request():
                body = self.document(url)
                assert body is not None
                await route.fulfill(content_type="text/html", body=body,
                                    headers={"Content-Security-Policy": CSP, "Referrer-Policy": "no-referrer"})
            else:
                asset = self.driver.assets[url]
                await route.fulfill(content_type=asset["type"], body=asset["body"])
            return

        assert url == API and request.method == "POST"
        assert headers.get("content-type", "").split(";")[0] == "application/json"
        body = request.post_data_json
        assert type(body) is dict and set(body) == {"action"} and body["action"] in ACTIONS
        action = body["action"]
        page = request.frame.page
        tabs = self.driver.tabs
        tab = tabs.setdefault(page, len(tabs) + 1)
        raw = headers.get("x-fixture-revision", "")
        expected = int(raw) if raw.isascii() and raw.isdecimal() and len(raw) <= 16 else None
        reply = await self.driver.call("request", role=self.role, tab=tab, action=action, expected=expected)
        dto = reply["dto"]
        headers = {"Cache-Control": "no-store"}
        if dto["status"] in ("joined", "frame", "left"):
            assert type(reply["revision"]) is int and reply["revision"] > 0
            headers["X-Fixture-Revision"] = str(reply["revision"])
        validate_dto(action, dto)
        self.events.append((tab, action, dto))
        held = self.hold and action == "frame" and dto["status"] == "frame"
        if held:
            self.hold = False
            self.held.set()
            await asyncio.wait_for(self.release.wait(), 15)
        await route.fulfill(status=200, json=dto, headers=headers)
        if held:
            self.delivered.set()
