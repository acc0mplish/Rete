"""Observe exact synthetic duty request routes and ordering."""

from urllib.parse import urlsplit

from duty_routes import PANEL_ROUTES, assert_routes
from duties_wire import (
    DEVICE_PATH, DUTY_PATH, SESSION_COOKIE, SESSION_PATH, TEAM_PATH, origin_for,
)


def duties_response(page):
    url = origin_for(page) + DUTY_PATH
    return lambda response: (
        response.url == url and response.request.method == "POST"
        and response.request.header_value("x-rete-workspace-action") == "duties"
    )


def panel_response(page, duty):
    url = origin_for(page) + PANEL_ROUTES[duty]
    if duty == "roster":
        return lambda response: (
            response.url == url and response.request.method == "GET"
            and response.request.header_value("x-rete-team-action") == "read"
        )
    return lambda response: (
        response.url == url and response.request.method == "POST"
        and response.request.header_value("x-rete-device-action") == "review"
        and response.request.post_data_json == {"action": "list", "query": ""}
    )


def team_change_response(page):
    url = origin_for(page) + TEAM_PATH
    return lambda response: (
        response.url == url and response.request.method == "POST"
        and response.request.header_value("x-rete-team-action") == "change"
    )


def device_detail_response(page, identifier):
    url = origin_for(page) + DEVICE_PATH
    return lambda response: (
        response.url == url and response.request.method == "POST"
        and response.request.header_value("x-rete-device-action") == "review"
        and response.request.post_data_json == {"action": "detail", "id": identifier}
    )


class Traffic:
    def __init__(self, page, duty):
        self.page = page
        self.duty = duty
        self.entries = []
        page.on("request", self._record)

    def _record(self, request):
        parts = urlsplit(request.url)
        headers = {str(key).lower(): str(value) for key, value in request.headers.items()}
        for name in (
            "x-rete-workspace-action", "x-rete-session-revision",
            "x-rete-team-action", "x-rete-device-action",
        ):
            value = request.header_value(name)
            if value is None:
                headers.pop(name, None)
            else:
                headers[name] = value
        self.entries.append({
            "method": request.method,
            "url": request.url,
            "path": parts.path,
            "query": parts.query,
            "origin": request.header_value("origin"),
            "cookie": request.header_value("cookie"),
            "content_type": request.header_value("content-type"),
            "post_data": request.post_data,
            "headers": headers,
        })

    def mark(self):
        return len(self.entries)

    def count(self, path, method=None):
        return sum(1 for entry in self.entries
                   if entry["path"] == path and (method is None or entry["method"] == method))

    def duties_count(self):
        return self.count(DUTY_PATH, "POST")

    def panel_count(self):
        return self.count(PANEL_ROUTES[self.duty])

    def assert_routes(self):
        assert_routes(self.entries, self.duty)

    def check_opening(self, mark, revision, session, duty):
        entries = [
            entry for entry in self.entries[mark:]
            if entry["path"] in (SESSION_PATH, DUTY_PATH, TEAM_PATH, DEVICE_PATH)
        ]
        duties = [entry for entry in entries if entry["path"] == DUTY_PATH]
        assert len(duties) == 1 and duties[0]["method"] == "POST", (
            "Duties check: expected one duty POST per opening"
        )
        duty_index = entries.index(duties[0])
        assert any(
            entry["path"] == SESSION_PATH and entry["method"] == "POST"
            and entry["headers"].get("x-rete-workspace-action") in ("login", "current")
            for entry in entries[:duty_index]
        ), "Duties check: duty requested before session"
        panel_path = PANEL_ROUTES[duty]
        panels = [(index, entry) for index, entry in enumerate(entries)
                  if entry["path"] == panel_path]
        assert len(panels) == 2, "Duties check: expected preflight and mount panel requests"
        origin = origin_for(self.page)
        for index, panel in panels:
            assert duty_index < index, "Duties check: panel fetched before duty"
            assert panel["url"] == origin + panel_path, "Duties check: initial panel route"
            if duty == "roster":
                assert panel["method"] == "GET" and panel["headers"].get("x-rete-team-action") == "read", (
                    "Duties check: initial team request"
                )
            else:
                assert (
                    panel["method"] == "POST"
                    and panel["headers"].get("x-rete-device-action") == "review"
                    and panel["post_data"] == '{"action":"list","query":""}'
                    and panel["origin"] == origin
                ), "Duties check: initial device request"
        expected_cookie = f"{SESSION_COOKIE}={session['value']}"
        for entry in [duties[0], *(panel for _, panel in panels)]:
            cookie = (entry["cookie"] or "").strip()
            assert cookie == expected_cookie, "Duties check: opening cookie mismatch"
        assert duties[0]["headers"].get("x-rete-session-revision") == revision, (
            "Duties check: duty revision mismatch"
        )
