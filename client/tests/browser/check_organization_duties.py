"""Run the synthetic organization duty journeys in isolated Chromium."""

import argparse
from functools import partial
import os
from pathlib import Path
import stat
import sys

if not __debug__ or "PYTHONOPTIMIZE" in os.environ:
    raise SystemExit("Assertions required. Remove -O/-OO and unset PYTHONOPTIMIZE.")
sys.dont_write_bytecode = True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--screenshots", type=Path, metavar="DIR")
    screenshots = parser.parse_args().screenshots
    if screenshots is not None:
        if not screenshots.is_dir() or any(screenshots.iterdir()):
            parser.error("--screenshots requires an empty existing directory")
        if stat.S_IMODE(screenshots.stat().st_mode) != 0o700:
            parser.error("--screenshots requires a 0700 directory")
        screenshots = screenshots.resolve()

    for name in ("DEBUG", "PWDEBUG", "DEBUG_FILE"):
        os.environ.pop(name, None)
    try:
        from check_organization_workspace import CASES, run

        sys.path[:0] = [
            str(CASES), str(Path(__file__).resolve().with_name("organization-duties")),
        ]
        from duties_journey import check

        for duty in ("roster", "devices"):
            for width in (320, 1280):
                run(False, screenshots, partial(check, width=width, duty=duty), duty=duty)
                print(
                    f"Synthetic organization duties journey passed: {duty} at {width}px",
                    flush=True,
                )
    except KeyboardInterrupt:
        raise SystemExit(130) from None
    except AssertionError as error:
        message = error.args[0] if type(error) is AssertionError and len(error.args) == 1 else None
        if isinstance(message, str) and message.startswith("Duties check: "):
            raise SystemExit(message) from None
        raise SystemExit("Synthetic organization duties assertion failed") from None
    except Exception:
        raise SystemExit("Synthetic organization duties journey failed") from None


if __name__ == "__main__":
    main()
