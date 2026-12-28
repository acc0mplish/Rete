"""Verify member scope read audit evidence for the PRD-180 fixture."""

from contextlib import closing
from datetime import datetime
from hashlib import sha256
import json
import re
import sqlite3


ISSUER = "https://localhost:9445"
ORGANIZATION_ID = "a"
ACTORS = (("u1", "m1"), ("u2", "m2"))
COLUMNS = {"organization_id", "actor_hash", "recorded_at", "returned_count"}
UTC_TIMESTAMP = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z"
)


def actor_hash(subject, member_id):
    payload = json.dumps([ISSUER, subject, member_id], separators=(",", ":"))
    return sha256(payload.encode("utf-8")).hexdigest()


def verify_audit(db_path, stage):
    if type(stage) is not int or stage not in (1, 2):
        raise ValueError("Invalid member scope audit stage")

    try:
        uri = db_path.absolute().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True)) as db:
            db.execute("BEGIN")
            columns = db.execute("PRAGMA table_xinfo(member_scope_read_audit)")
            if {column[1] for column in columns} != COLUMNS:
                raise AssertionError("Unexpected member scope audit columns")
            rows = db.execute(
                """
                SELECT organization_id, actor_hash, recorded_at, returned_count
                FROM member_scope_read_audit
                ORDER BY rowid
                LIMIT ?
                """,
                (stage + 1,),
            ).fetchall()
    except (OSError, sqlite3.Error):
        raise AssertionError("Could not read member scope audit") from None

    if len(rows) != stage:
        raise AssertionError("Unexpected member scope audit row count")
    for (organization, actor, recorded_at, count), identity in zip(rows, ACTORS):
        if organization != ORGANIZATION_ID or actor != actor_hash(*identity):
            raise AssertionError("Unexpected member scope audit organization or actor order")
        if type(count) is not int or count != 2:
            raise AssertionError("Unexpected member scope audit returned count")
        if not isinstance(recorded_at, str) or not UTC_TIMESTAMP.fullmatch(recorded_at):
            raise AssertionError("Invalid member scope audit UTC timestamp")
        try:
            datetime.fromisoformat(recorded_at[:-1] + "+00:00")
        except ValueError:
            raise AssertionError("Invalid member scope audit UTC timestamp") from None
