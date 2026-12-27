#!/usr/bin/env python3
"""Generate a setup.py fixture with a private collection-outage server config."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys


CONFIG_NAME = "server-outage.json"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", metavar="NEW_ABSOLUTE_DIRECTORY", type=Path)
    args = parser.parse_args()
    setup = Path(__file__).with_name("setup.py").resolve()
    subprocess.run(
        [sys.executable, str(setup), str(args.directory)],
        check=True,
        stdout=subprocess.DEVNULL,
    )
    directory = args.directory.resolve(strict=True)
    config = json.loads((directory / "server.json").read_text(encoding="utf-8"))
    config["collectionOutages"] = [{"site": "s1", "lastConfirmedAt": None}]

    output = directory / CONFIG_NAME
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        json.dump(config, file, ensure_ascii=False, indent=2)
        file.write("\n")
    print(output)


if __name__ == "__main__":
    main()
