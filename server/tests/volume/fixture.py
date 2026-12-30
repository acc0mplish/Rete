"""Guest-only synthetic migration fixture for the private Docker volume."""

import hashlib
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
from contextlib import closing

VOLUME = Path("/var/tmp")
BINARY = Path("/mnt/rete-server")
SOURCE = Path("/mnt/fixture.py")
PHASES = ("seed", "migrate", "reopen", "restore", "verify")
OLD, TARGET, BACKUP = "old.db", "rete.db", "old.db.migrated-backup"
SIDECARS = ("-wal", "-shm")
MARKER = ".phase"
SCHEMA = (
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value BLOB NOT NULL)",
    "CREATE TABLE fixed_codes (code INTEGER PRIMARY KEY, secret_hash BLOB NOT NULL, "
    "last_seen INTEGER NOT NULL, prev_hash BLOB)",
    "CREATE INDEX fixed_codes_last_seen ON fixed_codes (last_seen)",
    "CREATE TABLE retired_codes (code INTEGER PRIMARY KEY, retired_at INTEGER NOT NULL)",
    "CREATE INDEX retired_codes_retired_at ON retired_codes (retired_at)",
    "CREATE TABLE extra_table (id INTEGER PRIMARY KEY, note TEXT NOT NULL)",
)
ROWS = {
    "meta": [("server_key", b"Z" * 32)],
    "fixed_codes": [(123456, b"fixed-hash", 4102444800, b"previous-hash")],
    "retired_codes": [(654321, 4102444900)],
}


class FixtureError(Exception):
    pass

def require(condition, category):
    if not condition:
        raise FixtureError(category)

def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()

def check_mounts():
    mounts = [line.split() for line in Path("/proc/self/mountinfo").read_text().splitlines()]
    for path, access in ((Path("/"), "ro"), (VOLUME, "rw"), (BINARY, "ro"), (SOURCE, "ro")):
        options = [entry[5].split(",") for entry in mounts if entry[4] == str(path)]
        require(len(options) == 1 and access in options[0], "mount")
    require(not any(entry[4].startswith("/var/tmp/") for entry in mounts), "mount")
    volume = VOLUME.lstat()
    require(stat.S_ISDIR(volume.st_mode) and volume.st_uid == 0
            and stat.S_IMODE(volume.st_mode) == 0o1777, "volume")
    for path in (SOURCE, BINARY):
        require(stat.S_ISREG(path.lstat().st_mode), "mount")
    require(os.access(BINARY, os.X_OK), "binary")

def inventory(root, required, optional=()):
    names = {path.name for path in root.iterdir()}
    require(set(required) <= names <= set(required) | set(optional), "layout")
    for name in names:
        info = (root / name).lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 1000 and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o600, "file-mode")
    return names

def inspect_db(path, wal_row=True, use_wal=True):
    wal = path.with_name(path.name + "-wal")
    options = "mode=ro" if use_wal and wal.exists() else "mode=ro&immutable=1"
    with closing(sqlite3.connect(f"{path.as_uri()}?{options}", uri=True)) as db:
        require(db.execute("PRAGMA integrity_check").fetchall() == [("ok",)], "integrity")
        require(db.execute("PRAGMA user_version").fetchall() == [(3,)], "version")
        schema = db.execute("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")
        require(sorted(sql for (sql,) in schema) == sorted(SCHEMA), "schema")
        for table, rows in ROWS.items():
            require(db.execute(f"SELECT * FROM {table}").fetchall() == rows, "rows")
        expected = [(7, "wal-only")] if wal_row else []
        require(db.execute("SELECT * FROM extra_table").fetchall() == expected, "wal-row")

def seed(root):
    legacy = root / OLD
    with closing(sqlite3.connect(legacy)) as db:
        for sql in SCHEMA:
            db.execute(sql)
        for table, rows in ROWS.items():
            values = ", ".join("?" for _ in rows[0])
            db.executemany(f"INSERT INTO {table} VALUES ({values})", rows)
        db.execute("PRAGMA user_version = 3")
        db.commit()

    # Bypass SQLite close in the child so the committed row stays in the WAL.
    child = os.fork()
    if child == 0:
        try:
            db = sqlite3.connect(legacy)
            require(db.execute("PRAGMA journal_mode = WAL").fetchone() == ("wal",), "seed")
            db.execute("PRAGMA wal_autocheckpoint = 0")
            db.execute("INSERT INTO extra_table VALUES (7, 'wal-only')")
            db.commit()
            os._exit(0)
        except BaseException:
            os._exit(1)
    require(os.waitpid(child, 0)[1] == 0, "seed")
    inventory(root, (OLD, OLD + "-wal", OLD + "-shm"))
    require((root / (OLD + "-wal")).stat().st_size > 32, "wal-row")
    inspect_db(legacy, wal_row=False, use_wal=False)

def migrate(root, expected):
    result = subprocess.run(
        [BINARY, "--migrate-db", root / OLD, root / TARGET],
        cwd=root, env={}, stdin=subprocess.DEVNULL, capture_output=True, timeout=30,
    )
    if expected == "collision":
        require(result.returncode > 0 and b"both legacy database" in result.stderr, "collision")
    else:
        require(result.returncode == 0 and expected in result.stdout, "migration")

def published(root):
    optional = tuple(BACKUP + suffix for suffix in SIDECARS)
    names = inventory(root, (MARKER, TARGET, BACKUP), optional)
    inspect_db(root / TARGET)
    inspect_db(root / BACKUP)
    require(inventory(root, (MARKER, TARGET, BACKUP), optional) == names, "side-effects")
    return names

def snapshot(root, names):
    return {name: digest(root / name) for name in names}

def run_phase(root, phase):
    if phase == "seed":
        seed(root)
    elif phase == "migrate":
        inventory(root, (MARKER, OLD, OLD + "-wal", OLD + "-shm"))
        migrate(root, b"migrated SQLite database")
        published(root)
    else:
        names = published(root)
        if phase == "reopen":
            before = snapshot(root, names)
            migrate(root, b"nothing to migrate")
            require(snapshot(root, inventory(root, names)) == before, "no-op")
            with (root / OLD).open("xb") as stream:
                stream.write(b"synthetic collision\n")
            collision = names | {OLD}
            before = snapshot(root, inventory(root, collision))
            migrate(root, "collision")
            require(snapshot(root, inventory(root, collision)) == before, "collision")
            (root / OLD).unlink()
        elif phase == "restore":
            (root / TARGET).unlink()
            restored = {MARKER}
            for suffix in ("", *SIDECARS):
                if BACKUP + suffix in names:
                    (root / (BACKUP + suffix)).rename(root / (OLD + suffix))
                    restored.add(OLD + suffix)
            inventory(root, restored)
            inspect_db(root / OLD)
            migrate(root, b"migrated SQLite database")
            published(root)

def main():
    require(sys.version_info[:2] == (3, 12) and not sys.flags.optimize
            and sys.dont_write_bytecode and sys.argv[0] == str(SOURCE), "python")
    require(len(sys.argv) == 4, "arguments")
    phase, token, sha256 = sys.argv[1:]
    require(phase in PHASES and re.fullmatch("[0-9a-f]{32}", token)
            and re.fullmatch("[0-9a-f]{64}", sha256), "arguments")
    require(os.getuid() == os.geteuid() == 1000, "identity")
    os.umask(0o077)
    check_mounts()
    require(digest(BINARY) == sha256, "binary")
    root = VOLUME / f"rete-test-{token}"
    expected_entries = set() if phase == "seed" else {root.name}
    require({path.name for path in VOLUME.iterdir()} == expected_entries, "volume")
    if phase == "seed":
        root.mkdir(mode=0o700)
    info = root.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 1000
            and stat.S_IMODE(info.st_mode) == 0o700, "directory")
    marker = root / MARKER
    if phase != "seed":
        inventory(root, (MARKER,), (OLD, TARGET, BACKUP, *(name + suffix
                  for name in (OLD, BACKUP) for suffix in SIDECARS)))
        previous = PHASES[PHASES.index(phase) - 1]
        require(marker.read_bytes() == f"{token} {sha256} {previous}\n".encode(), "phase")
    run_phase(root, phase)
    with marker.open("x" if phase == "seed" else "w", encoding="ascii") as stream:
        stream.write(f"{token} {sha256} {phase}\n")
    print(f"PASS {phase}")


if __name__ == "__main__":
    try:
        main()
    except FixtureError as error:
        sys.exit(f"FAIL {error}")
    except Exception:
        sys.exit("FAIL operation")
