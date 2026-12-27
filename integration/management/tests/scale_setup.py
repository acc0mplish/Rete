#!/usr/bin/env python3
"""Generate a fresh setup.py fixture with 1,200 extra devices and 20 operators."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys


SYNTHETIC_DEVICES = 1200
SCALE_SUBJECTS = tuple(f"scale-operator-{index:02d}" for index in range(1, 21))
ORIGIN = "https://console.localhost:9443"
ISSUER = "https://localhost:9445"
CONFIG_NAME = "server-scale.json"
PROVIDER_CONFIG_NAME = "provider-scale.json"


def write_config(output, config):
    descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as file:
        json.dump(config, file, indent=2)
        file.write("\n")
    print(output)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", metavar="NEW_ABSOLUTE_DIRECTORY", type=Path)
    args = parser.parse_args()
    setup = Path(__file__).with_name("setup.py").resolve()
    subprocess.run([sys.executable, str(setup), str(args.directory)], check=True)
    directory = args.directory.resolve(strict=True)
    config = json.loads((directory / "server.json").read_text(encoding="utf-8"))
    provider = json.loads((directory / "provider.json").read_text(encoding="utf-8"))
    provider["enableScaleSubjects"] = True
    config["db"] = str(directory / "fleet-scale.sqlite")
    config["members"] = [
        dict(issuer=config["oidc"]["issuer"], subject=subject, id=subject,
             label=f"Scale Operator {index:02d}", role="admin",
             sites=[site["id"] for site in config["sites"]])
        for index, subject in enumerate(SCALE_SUBJECTS, 1)
    ]
    for index in range(1, SYNTHETIC_DEVICES + 1):
        device_id = f"scale-{index:04d}"
        config["devices"].append(dict(
            id=device_id,
            name=f"Scale Device {index:04d}",
            site="s1" if index % 2 else "s2",
            fingerprint=hashlib.sha256(device_id.encode("ascii")).hexdigest(),
            generation=1,
        ))

    write_config(directory / CONFIG_NAME, config)
    write_config(directory / PROVIDER_CONFIG_NAME, provider)


if __name__ == "__main__":
    main()
