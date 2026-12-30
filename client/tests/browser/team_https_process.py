"""Own the private assets and pipe protocol for the synthetic team HTTPS server."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import selectors
import shutil
import subprocess
import tempfile
import time

from check_organization_access import BUNDLE, CLIENT, HTML


SERVER = CLIENT.parent / "integration/management/organization/teams/https-server.mjs"
TEAM_BUNDLE = BUNDLE.replace(
    "tests/browser/organization-access.js", "tests/browser/organization-team-https.js"
).replace("envFile: false", "envDir: false")
ASSETS = {"fixture.js", "fixture.css"}
BUNDLE_LIMIT = 16 * 1024 * 1024
CONTROL_LIMIT = 512
CONTROL_TIMEOUT = 10
BUILD_TIMEOUT = 60
EXIT_TIMEOUT = 5


def _start(node, arguments, *, stdin, tmpdir):
    env = {"PATH": os.pathsep.join((str(node.parent), os.defpath))}
    if tmpdir is not None:
        env["TMPDIR"] = str(tmpdir)
    try:
        return subprocess.Popen(
            [str(node), *arguments],
            cwd=CLIENT,
            env=env,
            stdin=stdin,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            bufsize=0,
        )
    except OSError:
        raise AssertionError("Could not start team fixture process") from None


def _read_output(pipe, *, limit, deadline, line=False):
    output = bytearray()
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(pipe, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise AssertionError("Team fixture output timed out")
                chunk = os.read(pipe.fileno(), min(65536, limit - len(output) + 1))
                if not chunk:
                    if line:
                        raise AssertionError("Team server closed its control pipe")
                    return output
                output.extend(chunk)
                if len(output) > limit:
                    raise AssertionError("Team fixture output exceeded limit")
                if line and b"\n" in chunk:
                    if output.count(b"\n") != 1 or not output.endswith(b"\n"):
                        raise AssertionError("Unexpected team server control output")
                    return output
    except OSError:
        raise AssertionError("Could not read team fixture output") from None


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def _object(output):
    try:
        value = json.loads(output.decode("utf-8"), object_pairs_hook=_unique_object)
    except (ValueError, RecursionError):
        raise AssertionError("Invalid team fixture JSON") from None
    if not isinstance(value, dict):
        raise AssertionError("Expected a team fixture JSON object")
    return value


@contextmanager
def _fixture_process(node, arguments, *, stdin, tmpdir=None):
    process = _start(node, arguments, stdin=stdin, tmpdir=tmpdir)
    completed = False
    try:
        yield process
        completed = True
    finally:
        try:
            if process.stdin is not None:
                process.stdin.close()
        except OSError:
            completed = False
            raise AssertionError("Could not close team server control input") from None
        finally:
            try:
                status = process.wait(timeout=EXIT_TIMEOUT)
            except subprocess.TimeoutExpired:
                try:
                    process.kill()
                    process.wait(timeout=EXIT_TIMEOUT)
                except (OSError, subprocess.TimeoutExpired):
                    raise AssertionError("Could not stop team fixture process") from None
                if completed:
                    raise AssertionError("Team fixture process did not exit after input closed") from None
            else:
                if completed and status != 0:
                    raise AssertionError("Team fixture process exited unsuccessfully")
            finally:
                process.stdout.close()


def _write_assets(node, directory, bundle=TEAM_BUNDLE):
    with _fixture_process(
        node, ["--input-type=module", "-e", bundle], stdin=subprocess.DEVNULL
    ) as process:
        assets = _object(_read_output(
            process.stdout, limit=BUNDLE_LIMIT, deadline=time.monotonic() + BUILD_TIMEOUT
        ))
        if assets.keys() != ASSETS or any(type(asset) is not str for asset in assets.values()):
            raise AssertionError("Unexpected team fixture assets")

    assets["index.html"] = HTML
    try:
        for name in ("index.html", "fixture.js", "fixture.css"):
            fd = os.open(directory / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as asset:
                os.fchmod(asset.fileno(), 0o600)
                asset.write(assets[name].encode("utf-8"))
    except (OSError, UnicodeError):
        raise AssertionError("Could not write private team fixture assets") from None


def _control_response(process):
    return _object(_read_output(
        process.stdout, limit=CONTROL_LIMIT, deadline=time.monotonic() + CONTROL_TIMEOUT,
        line=True,
    ))


def _ready(process):
    ready = _control_response(process)
    if ready.keys() != {"origin", "pin", "bootstrap", "now"}:
        raise AssertionError("Unexpected team server ready fields")
    origin, pin, bootstrap, now = (ready[key] for key in ("origin", "pin", "bootstrap", "now"))
    match = isinstance(origin, str) and re.fullmatch(
        r"https://127\.0\.0\.1:([1-9][0-9]{0,4})", origin
    )
    if not match or int(match[1]) > 65535:
        raise AssertionError("Invalid team server origin")
    if not isinstance(pin, str) or not re.fullmatch(r"[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=", pin):
        raise AssertionError("Invalid team server pin")
    if not isinstance(bootstrap, str) or not re.fullmatch(r"[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]", bootstrap):
        raise AssertionError("Invalid team server bootstrap token")
    if type(now) is not int or not 0 <= now <= 253402300799999:
        raise AssertionError("Invalid team server clock")
    return ready


@contextmanager
def team_server(*, _scoped_devices=False):
    """Yield private ready metadata and the acknowledged revoke operation."""
    executable = shutil.which("node")
    if executable is None:
        raise AssertionError("Node is required for the team HTTPS fixture")
    node = Path(executable).resolve()
    with tempfile.TemporaryDirectory(prefix="rete-team-https-") as directory:
        root = Path(directory).resolve()
        root.chmod(0o700)
        bundle = TEAM_BUNDLE.replace("organization-team-https.js", "scoped-devices/https-page.js")
        _write_assets(node, root, bundle if _scoped_devices else TEAM_BUNDLE)
        mode = ["--scoped-devices"] if _scoped_devices else []
        with _fixture_process(
            node, [str(SERVER), str(root), *mode], stdin=subprocess.PIPE, tmpdir=root
        ) as process:
            ready = _ready(process)

            def revoke():
                try:
                    command = b"revoke\n"
                    written = process.stdin.write(command)
                    if written != len(command):
                        raise AssertionError("Incomplete team server revoke write")
                except (OSError, ValueError):
                    raise AssertionError("Could not send team server revoke") from None
                response = _control_response(process)
                status = response.get("status")
                if response.keys() != {"status"} or type(status) is not int or status != 204:
                    raise AssertionError("Team server did not acknowledge revoke")

            yield ready, revoke
