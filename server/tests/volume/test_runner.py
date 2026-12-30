"""Offline checks for the container create/start boundary."""

from contextlib import redirect_stderr, redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("volume_runner", Path(__file__).with_name("run.py"))
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)
TOKEN = "a" * 32
VOLUME = "f" * 64
GUARD = "b" * 64
IDS = [str(i) * 64 for i in range(1, 6)]
IMAGE = "sha256:" + "c" * 64


class RunnerTest(unittest.TestCase):
    def setUp(self):
        self.starts, self.removed, self.calls = [], [], []
        self.volume = [VOLUME, "local", "local", None, {"com.docker.volume.anonymous": ""}]
        self.containers = {}
        self.after_create = lambda cid, data: None
        self.fail_start = False

    def create(self, args):
        name = args[args.index("--name") + 1]
        self.assertIn(f"{runner.LABEL}={TOKEN}", args)
        self.assertNotIn("--rm", args)
        mounts = [dict(Type="volume", Name=VOLUME, Destination="/var/tmp", Driver="local", RW=True)]
        if "--volume" in args:
            self.assertEqual(args[args.index("--volume") + 1], "/var/tmp")
            self.assertEqual(args[-1], IMAGE)
            self.assertNotIn("--mount", args)
            cid, parents, declared = GUARD, None, {"/var/tmp": {}}
        else:
            self.assertEqual(args[args.index("--volumes-from") + 1], GUARD)
            self.assertEqual(args[-6], IMAGE)
            self.assertIn(GUARD, self.containers)
            cid = IDS[runner.PHASES.index(args[-3])]
            parents, declared = [GUARD], None
            for i, arg in enumerate(args):
                if arg == "--mount":
                    kind, source, target, mode = args[i+1].split(",")
                    self.assertEqual((kind, mode), ("type=bind", "readonly"))
                    mounts.append(dict(Type="bind", Source=source[7:], Destination=target[7:], RW=False))
        self.assertNotIn(cid, self.containers)
        data = [cid, "/" + name, TOKEN, IMAGE, "created", mounts, None, parents, declared, None]
        self.containers[cid] = data
        self.after_create(cid, data)
        return cid

    def docker(self, *args, **kwargs):
        self.assertEqual(args[:4], ("--config", "/dev/null", "--host", "unix:///mock"))
        command = args[4:6]
        self.calls.append(command)
        self.assertNotIn(command, [("volume", "rm"), ("volume", "create")])
        if command == ("image", "inspect"):
            output = json.dumps([IMAGE, "linux", None])
        elif command == ("volume", "inspect"):
            self.assertEqual(args[-1], VOLUME)
            if self.volume is None:
                return SimpleNamespace(returncode=1, stdout=b"")
            output = json.dumps(self.volume)
        elif command == ("container", "create"):
            output = self.create(args)
        elif command == ("container", "ls"):
            self.assertIn(f"label={runner.LABEL}={TOKEN}", args)
            output = " ".join(k for k, v in self.containers.items() if f"name=^{v[1]}$" in args)
        elif command == ("container", "inspect"):
            output = json.dumps(self.containers[args[-1]])
        elif command == ("container", "start"):
            self.assertEqual(args[-1], IDS[len(self.starts)])
            self.assertEqual(self.calls[-4:-1], [("container", "inspect")] * 2 + [("volume", "inspect")])
            self.starts.append(runner.PHASES[len(self.starts)])
            self.containers[args[-1]][4] = "exited"
            output = "FAIL" if self.fail_start else "PASS " + self.starts[-1]
        elif command == ("container", "rm"):
            cid = args[-1]
            self.assertEqual(args[6:], ("--volumes" if cid == GUARD else "--force", cid))
            self.containers.pop(cid)
            self.removed.append(cid)
            output = cid
        else:
            self.fail(command)
        return SimpleNamespace(returncode=0, stdout=(output + "\n").encode())

    def invoke(self):
        binary = Path(__file__).resolve()
        info = runner.file_identity(binary.lstat())
        with patch.object(runner.subprocess, "run", side_effect=AssertionError("unexpected process")), \
                patch.object(runner, "docker", self.docker), \
                patch.object(runner, "docker_host", return_value="unix:///mock"), \
                patch.object(runner.secrets, "token_hex", return_value=TOKEN), \
                patch.object(runner, "approved_binary", return_value=info), \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            runner.run(["--image", IMAGE, "--binary", str(binary), "--sha256", "d" * 64])

    def rejected(self, removed):
        with self.assertRaises(runner.RunError):
            self.invoke()
        self.assertEqual(self.starts, [])
        self.assertEqual(self.removed, removed)

    def change_phase(self, change, removed=None):
        self.after_create = lambda cid, data: change(data) if cid != GUARD else None
        self.rejected([IDS[0], GUARD] if removed is None else removed)

    def test_owner_changes_during_create(self):
        self.change_phase(lambda _: self.volume.__setitem__(4, {runner.LABEL: "foreign"}), [IDS[0]])

    def test_volume_disappears(self):
        self.change_phase(lambda _: setattr(self, "volume", None), [IDS[0]])

    def test_options_change(self):
        self.change_phase(lambda _: self.volume.__setitem__(3, {"type": "tmpfs"}), [IDS[0]])

    def test_wrong_mount(self):
        self.change_phase(lambda data: data[5][0].update(Name="e" * 64))

    def test_missing_mount(self):
        self.change_phase(lambda data: data[5].clear())

    def test_writable_bind(self):
        self.change_phase(lambda data: data[5][1].update(RW=True))

    def test_wrong_id(self):
        self.change_phase(lambda data: data.__setitem__(0, "e" * 64), [GUARD])

    def test_unowned_container(self):
        self.change_phase(lambda data: data.__setitem__(2, "foreign"), [GUARD])

    def test_guardian_identity_changed(self):
        self.change_phase(lambda _: self.containers[GUARD].__setitem__(0, "e" * 64), [IDS[0]])

    def test_guardian_label_changed(self):
        self.change_phase(lambda _: self.containers[GUARD].__setitem__(2, "foreign"), [IDS[0]])

    def test_extra_guardian_volume(self):
        self.after_create = lambda cid, data: data[5].append(dict(data[5][0], Destination="/extra"))
        self.rejected([])

    def test_named_guardian_volume(self):
        self.after_create = lambda cid, data: data[5][0].update(Name="existing")
        self.rejected([])

    def test_explicit_guardian_mount(self):
        self.after_create = lambda cid, data: data.__setitem__(9, [{"Source": VOLUME}])
        self.rejected([])

    def test_guardian_started(self):
        self.change_phase(lambda _: self.containers[GUARD].__setitem__(4, "running"), [IDS[0]])

    def test_lost_guardian_response(self):
        def lost(cid, data):
            raise runner.RunError
        self.after_create = lost
        self.rejected([GUARD])

    def test_lost_create_response(self):
        def lost(cid, data):
            if cid != GUARD:
                raise runner.RunError
        self.after_create = lost
        self.rejected([IDS[0], GUARD])

    def test_failed_attach(self):
        self.fail_start = True
        with self.assertRaises(runner.RunError):
            self.invoke()
        self.assertEqual(self.starts, ["seed"])
        self.assertEqual(self.removed, [IDS[0], GUARD])
        self.assertFalse(self.containers)

    def test_healthy(self):
        self.invoke()
        self.assertEqual(self.starts, list(runner.PHASES))
        self.assertEqual(self.removed, IDS + [GUARD])
        self.assertNotIn(("volume", "rm"), self.calls)
        self.assertFalse(self.containers)


if __name__ == "__main__":
    unittest.main()
