"""Local SSH acceptance driver for fixed synthetic terminal frames."""

from contextlib import ExitStack
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from threading import Event
import time

import paramiko


FIXTURES = Path(__file__).resolve().parent
FRAMES = FIXTURES.parent.parent / "scripts" / "terminal-frames.mjs"
TIMEOUT = 4
FRAME_LIMIT = 2 * 1024 * 1024 + 8 * 14
POINT = b'{"generation":2,"point":{"x":24,"y":12}}\n'
USERNAME = "terminal-fixture"


class SessionOnly(paramiko.ServerInterface):
    # ServerInterface rejects all other authentication and request callbacks.
    def __init__(self, key):
        self.key = key
        self.opened = False

    def get_allowed_auths(self, username):
        return "publickey"

    def check_auth_publickey(self, username, key):
        if username == USERNAME and key == self.key:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        if kind == "session" and not self.opened:
            self.opened = True
            return paramiko.OPEN_SUCCEEDED
        return paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED


def denied(error_type, operation, *args, **kwargs):
    try:
        operation(*args, **kwargs)
    except error_type:
        return
    raise AssertionError(f"unexpected success: {operation.__name__}")


def run_node(node, script, args, protocol, data=b""):
    return subprocess.run(
        [node, str(script), *args],
        input=data,
        capture_output=True,
        env={"TERM": "xterm-kitty" if protocol == "kitty" else "mlterm"},
        timeout=TIMEOUT,
        shell=False,
    )


def read_eof(channel, limit):
    deadline = time.monotonic() + TIMEOUT
    result = bytearray()
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("SSH channel read deadline")
        channel.settimeout(remaining)
        chunk = channel.recv(min(65536, limit + 1 - len(result)))
        if not chunk:
            return bytes(result)
        result.extend(chunk)
        if len(result) > limit:
            raise ValueError("SSH channel payload exceeds fixture limit")


def outgoing(sample, scenario):
    if scenario == "abort":
        return sample[:-14] + bytes([4]) + sample[-13:]
    if scenario == "stale":
        offset = 0
        for _ in range(4):
            offset += 14 + int.from_bytes(sample[offset + 10:offset + 14], "big")
        return sample[:offset] + sample[-14:]
    return sample


def exchange(node, protocol, scenario, server_channel, client_channel):
    confirm = f"--confirm-{protocol}"
    sent = run_node(node, FRAMES, ["--send", confirm], protocol)
    sent.check_returncode()
    wire = outgoing(sent.stdout, scenario)
    assert 0 < len(wire) <= FRAME_LIMIT
    # In this single-threaded exchange each write must fit the peer's SSH window.
    server_channel.settimeout(TIMEOUT)
    server_channel.sendall(wire)
    server_channel.shutdown_write()
    received = read_eof(client_channel, FRAME_LIMIT)
    assert received == wire
    parsed = run_node(node, FRAMES, ["--receive", confirm], protocol, received)
    rejection = {"stale": "missing-current-frame", "abort": "interrupted"}.get(scenario)
    if rejection:
        assert parsed.returncode == 1 and parsed.stdout == b""
        assert parsed.stderr == f"{rejection}\n".encode()
    else:
        parsed.check_returncode()
        assert json.loads(parsed.stdout) == {
            "ok": True, "protocol": protocol, "generation": 2,
            "width": 32, "height": 18, "stale": 1,
        }
    viewer = run_node(node, FIXTURES / "terminal-ssh.mjs", [protocol, scenario], protocol, received)
    viewer.check_returncode()
    expected = POINT if scenario == "approved" else b""
    assert viewer.stdout == expected
    client_channel.settimeout(TIMEOUT)
    if viewer.stdout:
        client_channel.sendall(viewer.stdout)
    client_channel.shutdown_write()
    assert read_eof(server_channel, len(POINT)) == expected


def open_transport(stack, sock):
    transport = paramiko.Transport(sock, default_window_size=2 * FRAME_LIMIT)
    stack.callback(transport.close)
    transport.banner_timeout = TIMEOUT
    transport.handshake_timeout = TIMEOUT
    transport.auth_timeout = TIMEOUT
    transport.channel_timeout = TIMEOUT
    return transport


def verify(node, protocol, scenario):
    host_key = paramiko.ECDSAKey.generate()
    approved_key = paramiko.ECDSAKey.generate()
    server = SessionOnly(approved_key)
    with ExitStack() as stack:
        left, right = socket.socketpair()
        stack.enter_context(left)
        stack.enter_context(right)
        server_transport = open_transport(stack, left)
        client = open_transport(stack, right)
        server_transport.add_server_key(host_key)
        ready = Event()
        server_transport.start_server(event=ready, server=server)
        client.start_client(timeout=TIMEOUT)
        assert ready.wait(TIMEOUT) and server_transport.is_active()
        assert client.get_remote_server_key() == host_key, "SSH host identity mismatch"
        denied(paramiko.AuthenticationException, client.auth_none, USERNAME)
        denied(paramiko.AuthenticationException, client.auth_password, USERNAME, "fixture",
               fallback=False)
        denied(paramiko.AuthenticationException, client.auth_publickey, USERNAME,
               paramiko.ECDSAKey.generate())
        client.auth_publickey(USERNAME, approved_key)
        assert client.is_authenticated() and server_transport.is_authenticated()
        endpoint = ("127.0.0.1", 1)
        denied(paramiko.ChannelException, client.open_channel, "direct-tcpip", endpoint, endpoint)
        denied(paramiko.ChannelException, client.open_channel, "unknown-fixture")
        assert client.global_request("unknown-fixture") is None and client.is_active()
        denied(paramiko.SSHException, client.request_port_forward, *endpoint)
        client_channel = stack.enter_context(client.open_session(timeout=TIMEOUT))
        server_channel = server_transport.accept(TIMEOUT)
        assert server_channel is not None
        stack.enter_context(server_channel)
        denied(paramiko.ChannelException, client.open_session, TIMEOUT)
        exchange(node, protocol, scenario, server_channel, client_channel)
        # Run the request after payload exchange. Paramiko closes a client channel
        # on a rejected channel request.
        assert client_channel.active and not client_channel.closed
        if scenario in ("approved", "revoked"):
            denied(paramiko.SSHException, client_channel.invoke_shell)
        else:
            denied(paramiko.SSHException, client_channel.exec_command, "fixture")
        assert client.is_active()


def main():
    node, protocol, scenario = sys.argv[1:]
    assert protocol in ("kitty", "sixel")
    assert scenario in ("approved", "revoked", "stale", "abort")
    roots = [Path(root).resolve() for root in os.environ["PYTHONPATH"].split(os.pathsep)
             if Path(root).is_absolute()]
    assert any(Path(paramiko.__file__).resolve().is_relative_to(root) for root in roots)
    assert paramiko.__version__ == "5.1.0", "requires isolated Paramiko 5.1.0"
    verify(node, protocol, scenario)
    print(json.dumps({"protocol": protocol, "scenario": scenario}))


if __name__ == "__main__":
    main()
