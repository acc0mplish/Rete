"""Drive the ignored Rust fixture through isolated local Chrome contexts."""

import sys
from urllib.parse import urlsplit

from playwright.sync_api import Error, sync_playwright

ORG = "__Host-rete_org"
PERSONAL = "rete_auth"

def call(page, path, status, method="GET"):
    result = page.evaluate(
        """async ([path, method]) => {
            const scoped = path.startsWith("/view/") || path.startsWith("/pulse/");
            const request = scoped && window.fixtureRequest || fetch;
            const response = await request(path, {
                method, cache: "no-store", signal: AbortSignal.timeout(5000)
            });
            return [response.status, await response.text()];
        }""",
        [path, method],
    )
    assert result[0] == status, (path, status, result[0])
    return result[1]

def post(page, path, status=204):
    return call(page, path, status, "POST")

def cookie(context, name):
    matches = [value for value in context.cookies() if value["name"] == name]
    assert len(matches) == 1, name
    value = matches[0]
    assert value["domain"] == "127.0.0.1" and value["path"] == "/"
    assert value["secure"] and value["httpOnly"] and value["sameSite"] == "Strict"
    return value

def new_context(browser, origin):
    context = browser.new_context(service_workers="block")
    context.route("**/*", lambda route: (
        route.continue_() if route.request.url.startswith(origin + "/") else route.abort()
    ))
    context.set_default_timeout(5000)
    return context
def tab(context, origin):
    page = context.new_page()
    assert page.goto(origin + "/").status == 200
    return page
def read_stream(page, expected):
    chunks, done = page.evaluate(
        """async (size) => {
            const reader = window.fixtureReader;
            let timer;
            try {
                return await Promise.race([
                    (async () => {
                        const bytes = [];
                        do {
                            const {value, done} = await reader.read();
                            if (done) return [bytes, true];
                            bytes.push(...value);
                        } while (bytes.length < size);
                        return [bytes, false];
                    })(),
                    new Promise((_, reject) => {
                        timer = setTimeout(() => reject(Error("view read deadline")), 5000);
                    }),
                ]);
            } finally {
                clearTimeout(timer);
            }
        }""",
        len(expected),
    )
    assert bytes(chunks) == expected
    assert done == (expected == b"")

def open_view(page):
    live, pending, status = page.evaluate(
        """async () => {
            const prepared = await fetch("/prepare", {method: "POST", cache: "no-store"});
            if (!prepared.ok || prepared.headers.get("cache-control") !== "private, no-store")
                throw Error("prepare failed");
            const [live, pending, credential] = (await prepared.text()).split(" ");
            if (!credential) throw Error("missing page credential");
            window.fixtureRequest = (path, options) => {
                if (!path.startsWith("/view/") && !path.startsWith("/pulse/"))
                    throw Error("invalid page route");
                return fetch(path, {...options, mode: "same-origin", redirect: "error",
                    headers: {Authorization: "Bearer " + credential}});
            };
            const response = await window.fixtureRequest(`/view/${live}/${live}`, {cache: "no-store"});
            window.fixtureReader = response.body.getReader();
            return [live, pending, response.status];
        }""",
    )
    assert status == 200
    read_stream(page, b"view")
    return live, pending

def pulse(page, view):
    post(page, f"/pulse/{view}")
    read_stream(page, b"pulse")

def replay(page, origin, saved, view):
    context = page.context
    context.clear_cookies()
    context.add_cookies([{
        "name": ORG, "value": saved["value"], "url": origin + "/",
        "httpOnly": True, "secure": True, "sameSite": "Strict",
    }])
    call(page, "/account", 401)
    for grant in view:
        call(page, f"/view/{view[0]}/{grant}", 401)
    post(page, "/logout", 401)
    post(page, "/login/alice", 401)
    assert cookie(context, ORG)["value"] == saved["value"]

def lifecycle(browser, origin):
    original, replacement, independent, other, stale = (
        new_context(browser, origin) for _ in range(5)
    )
    first, sibling = tab(original, origin), tab(original, origin)
    fresh, control = tab(replacement, origin), tab(independent, origin)
    offboard, replay_page = tab(other, origin), tab(stale, origin)
    post(first, "/personal")
    personal = cookie(original, PERSONAL)
    call(sibling, "/account", 401)
    post(sibling, "/role/pause", 401)
    call(fresh, "/personal", 401)
    post(first, "/login/alice")
    alice = call(first, "/account", 200)
    assert alice.startswith("org/issuer/alice ")
    assert call(sibling, "/account", 200) == alice
    post(sibling, "/role/pause", 403)
    old = cookie(original, ORG)
    live, pending = open_view(first)
    call(sibling, f"/view/{live}/{pending}", 403)
    post(sibling, f"/pulse/{live}", 403)
    views = (live, pending), open_view(sibling)
    post(control, "/login/control")
    control_actor = call(control, "/account", 200)
    assert control_actor.startswith("org/other-issuer/alice ")
    control_view, _ = open_view(control)
    post(offboard, "/login/offboarded")
    offboard_actor = call(offboard, "/account", 200)
    assert offboard_actor.startswith("other-org/issuer/alice ")
    assert len({record.split()[1] for record in (alice, control_actor, offboard_actor)}) == 3
    offboard_cookie = cookie(other, ORG)
    offboard_view = open_view(offboard)

    call(control, f"/view/{views[0][0]}/{views[0][1]}", 403)
    call(control, f"/view/{control_view}/{views[0][1]}", 403)
    call(sibling, f"/view/{views[1][0]}/{views[0][1]}", 403)
    call(sibling, f"/view/{live}/{pending}", 403)
    post(sibling, f"/pulse/{live}", 403)
    pulse(first, live)
    assert call(control, "/counts", 200) == "4 4"

    post(fresh, "/login/alice")
    assert call(fresh, "/account", 200) == alice
    current = cookie(replacement, ORG)
    assert current["value"] != old["value"]
    assert call(control, "/counts", 200) == "2 2"
    for page, view in zip((first, sibling), views):
        read_stream(page, b"")
        call(page, "/account", 401)
        replay(replay_page, origin, old, view)
    assert cookie(original, PERSONAL) == personal
    call(sibling, "/personal", 204)

    post(fresh, "/personal")
    logged_out = open_view(fresh)
    call(fresh, f"/view/{logged_out[0]}/{logged_out[0]}", 403)
    for view in views:
        call(fresh, f"/view/{logged_out[0]}/{view[1]}", 403)
    post(fresh, "/logout")
    read_stream(fresh, b"")
    assert all(value["name"] != ORG for value in replacement.cookies())
    call(fresh, "/personal", 204)
    replay(replay_page, origin, current, logged_out)
    assert call(control, "/counts", 200) == "2 2"

    post(fresh, "/login/alice")
    paused_cookie = cookie(replacement, ORG)
    paused = open_view(fresh)
    post(control, "/role/pause")
    read_stream(fresh, b"")
    replay(replay_page, origin, paused_cookie, paused)
    replacement.clear_cookies()
    post(fresh, "/login/alice", 403)
    assert call(control, "/counts", 200) == "2 2"
    pulse(control, control_view)
    pulse(offboard, offboard_view[0])

    post(control, "/role/offboard")
    read_stream(offboard, b"")
    replay(replay_page, origin, offboard_cookie, offboard_view)
    other.clear_cookies()
    post(offboard, "/login/offboarded", 403)
    assert call(control, "/counts", 200) == "1 1"
    assert call(control, "/account", 200) == control_actor
    pulse(control, control_view)

def main(origin, pin):
    address = urlsplit(origin)
    assert address.port and origin == f"https://127.0.0.1:{address.port}"
    with sync_playwright() as playwright:
        args = [
            "--disable-background-networking", "--disable-component-update", "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
        ]
        unpinned = playwright.chromium.launch(channel="chrome", args=args)
        try:
            tab(new_context(unpinned, origin), origin)
        except Error as error:
            assert "net::ERR_CERT_AUTHORITY_INVALID" in str(error), str(error)
        else:
            raise AssertionError("Chrome accepted the unpinned fixture certificate")
        finally:
            unpinned.close()
        browser = playwright.chromium.launch(channel="chrome", args=[
            *args, f"--ignore-certificate-errors-spki-list={pin}",
        ])
        try:
            lifecycle(browser, origin)
        finally:
            browser.close()


if __name__ == "__main__":
    main(*sys.argv[1:])
