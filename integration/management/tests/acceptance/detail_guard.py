"""Check that detail navigation stays read-only."""

from contextlib import contextmanager

from check import require


@contextmanager
def observe(page):
    write_seen = False
    websocket_seen = False

    def record_request(request):
        nonlocal write_seen
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            write_seen = True

    def record_websocket(_websocket):
        nonlocal websocket_seen
        websocket_seen = True

    page.on("request", record_request)
    try:
        page.on("websocket", record_websocket)
        try:
            yield
        finally:
            page.remove_listener("websocket", record_websocket)
    finally:
        page.remove_listener("request", record_request)

    require(not write_seen, "Detail navigation triggered a write request")
    require(not websocket_seen, "Detail navigation opened a WebSocket")
