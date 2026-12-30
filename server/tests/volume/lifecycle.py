"""Bounded ownership of the unstarted guardian and its isolated borrowers."""

from contextlib import contextmanager
import json
import re

LABEL = "rete.synthetic-volume.owner"
HEX = "[0-9a-f]{64}"
OWNER = '{{json (index .Config.Labels "' + LABEL + '")}}'
INSPECT = ('[{{json .Id}},{{json .Name}},' + OWNER + ',{{json .Image}},'
           '{{json .State.Status}},{{json .Mounts}},{{json .HostConfig.Binds}},'
           '{{json .HostConfig.VolumesFrom}},{{json (index .Config "Volumes")}},'
           '{{json (index .HostConfig "Mounts")}}]')
VOLUME = ('[{{json .Name}},{{json .Driver}},{{json .Scope}},'
          '{{json (index . "Options")}},{{json .Labels}}]')


class RunError(Exception):
    pass


def checked(docker, *args):
    result = docker(*args)
    if result.returncode:
        raise RunError
    return result.stdout


def identifier(raw):
    if not re.fullmatch(HEX.encode(), raw.strip()):
        raise RunError
    return raw.strip().decode("ascii")


class Container:
    def __init__(self, docker, image, token, phase, guardian, binds):
        self.docker, self.image, self.token = docker, image, token
        self.name = f"rete-test-{token}-{phase}"
        self.guardian, self.binds = guardian, binds
        self.cid = self.pinned = None

    def inspect(self):
        raw = checked(self.docker, "container", "inspect", "--format", INSPECT, self.cid)
        data = json.loads(raw)
        expected = [self.cid, "/" + self.name, self.token, self.image]
        if not isinstance(data, list) or len(data) != 10 or data[:4] != expected:
            raise RunError
        return data[4:]

    def volume(self):
        status, mounts, binds, parents, declared, explicit = self.inspect()
        if status != "created" or not isinstance(mounts, list) or binds not in (None, []):
            raise RunError
        if self.guardian is None:
            if explicit not in (None, []) or parents not in (None, []) or declared != {"/var/tmp": {}}:
                raise RunError
        elif parents != [self.guardian.cid] or declared not in (None, {}):
            raise RunError
        expected = self.binds or {}
        if len(mounts) != len(expected) + 1 or not all(isinstance(m, dict) for m in mounts):
            raise RunError
        destinations = {m["Destination"]: m for m in mounts if isinstance(m.get("Destination"), str)}
        if destinations.keys() != expected.keys() | {"/var/tmp"}:
            raise RunError
        for target, source in expected.items():
            bind = destinations[target]
            if bind.get("Type") != "bind" or bind.get("Source") != source or bind.get("RW") is not False:
                raise RunError
        mount = destinations["/var/tmp"]
        name = mount.get("Name")
        if (mount.get("Type") != "volume" or mount.get("Driver") != "local"
                or mount.get("RW") is not True or not isinstance(name, str)
                or not re.fullmatch(HEX, name) or self.pinned not in (None, name)):
            raise RunError
        self.pinned = name
        if self.guardian is None:
            data = json.loads(checked(self.docker, "volume", "inspect", "--format", VOLUME, name))
            if (not isinstance(data, list) or len(data) != 5 or data[:3] != [name, "local", "local"]
                    or data[3] not in (None, {})
                    or data[4] not in (None, {}, {"com.docker.volume.anonymous": ""})):
                raise RunError
        return name

    def cleanup(self):
        if self.cid is None:
            # A lost create response may still leave a container. Discover only
            # the exact random name and label, then verify again by full ID.
            raw = checked(self.docker, "container", "ls", "-aq", "--no-trunc",
                          "--filter", f"name=^/{self.name}$", "--filter", f"label={LABEL}={self.token}")
            if not raw.strip():
                return
            self.cid = identifier(raw)
        if self.guardian is None:
            self.volume()
            checked(self.docker, "container", "rm", "--volumes", self.cid)
        else:
            self.inspect()
            checked(self.docker, "container", "rm", "--force", self.cid)


@contextmanager
def created(docker, image, token, phase, guardian=None, binds=None, digest=None):
    item = Container(docker, image, token, phase, guardian, binds)
    args = ["container", "create", "--name", item.name, "--label", f"{LABEL}={token}",
            "--pull", "never", "--network", "none", "--cap-drop", "ALL",
            "--security-opt", "no-new-privileges", "--read-only", "--user", "1000:1000",
            "--no-healthcheck", "--ipc", "none", "--log-driver", "none"]
    if guardian is None:
        args.extend(["--volume", "/var/tmp", "--entrypoint", "/usr/bin/python3", image])
    else:
        args.extend(["--volumes-from", guardian.cid])
        for target, source in binds.items():
            args.extend(["--mount", f"type=bind,source={source},target={target},readonly"])
        args.extend(["--entrypoint", "/usr/bin/python3", image, "-B", "/mnt/fixture.py",
                     phase, token, digest])
    try:
        item.cid = identifier(checked(docker, *args))
        yield item
    finally:
        item.cleanup()
