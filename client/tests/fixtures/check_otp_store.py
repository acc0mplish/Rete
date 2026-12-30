"""Build and run the standalone synthetic macOS OTP store contract."""
import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tempfile

FIXTURE = Path(__file__).resolve().with_name("otp-store-contract.m")


def run(stage, command, root, env):
    try:
        return subprocess.run(
            command, cwd=root, env=env, stdin=subprocess.DEVNULL,
            capture_output=True, timeout=60, check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise RuntimeError(f"{stage} could not complete") from error


def check_contract(root):
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(root),
        "CFFIXED_USER_HOME": str(root),
        "TMPDIR": str(root),
        "CLANG_MODULE_CACHE_PATH": str(root),
        "XDG_CACHE_HOME": str(root),
        "XCRUN_CACHE_DISABLE": "1",
        "LC_ALL": "C",
    }
    executable = root / "otp-store-contract"
    build = run("compile", [
        "/usr/bin/clang", "-fobjc-arc", "-fobjc-exceptions",
        "-fno-modules", "-framework", "Foundation",
        "-framework", "LocalAuthentication", "-framework", "Security",
        str(FIXTURE), "-o", str(executable),
    ], root, env)
    if build.returncode != 0:
        raise RuntimeError("fixture compile failed")

    audit = run("import audit", ["/usr/bin/nm", "-u", "-j", str(executable)], root, env)
    symbols = set(audit.stdout.splitlines())
    if (audit.returncode != 0 or audit.stderr
            or b"_kSecClass" not in symbols or b"_kSecValueData" not in symbols):
        raise RuntimeError("fixture imports could not be verified")
    if any(symbol.startswith(b"_Sec") for symbol in symbols):
        raise RuntimeError("fixture imports a Security function")

    before = set(root.rglob("*"))
    executable_hash = hashlib.sha256(executable.read_bytes()).digest()
    result = run("fixture execution", [str(executable)], root, env)
    if set(root.rglob("*")) != before:
        raise RuntimeError("fixture changed the temporary directory entries")
    if hashlib.sha256(executable.read_bytes()).digest() != executable_hash:
        raise RuntimeError("fixture changed its executable")
    if result.returncode != 0:
        failure = re.fullmatch(rb"OTP contract assertion failed at line ([0-9]{1,3})\n", result.stderr)
        if failure and not result.stdout:
            line = failure.group(1).decode("ascii")
            raise RuntimeError(f"fixture assertion failed at line {line}")
        raise RuntimeError("fixture execution failed")
    if result.stdout or result.stderr:
        raise RuntimeError("fixture produced unexpected output")


def main():
    if sys.platform != "darwin":
        print("OTP store contract requires macOS", file=sys.stderr)
        return 1
    try:
        with tempfile.TemporaryDirectory(prefix="rete-otp-contract-", dir="/private/tmp") as temporary:
            check_contract(Path(temporary))
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 1
    except OSError:
        print("OTP store contract could not manage its temporary directory", file=sys.stderr)
        return 1
    print("OTP store contract passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
