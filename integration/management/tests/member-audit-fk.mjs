export function rejectMemberAuditCommit(db) {
  db.exec(`
    BEGIN;
    CREATE TABLE member_audit_fixture_parent (id TEXT PRIMARY KEY) STRICT;
    INSERT INTO member_audit_fixture_parent SELECT DISTINCT organization_id FROM member_scope_read_audit;
    ALTER TABLE member_scope_read_audit RENAME TO member_audit_fixture_original;
    CREATE TABLE member_scope_read_audit (
      organization_id TEXT NOT NULL REFERENCES member_audit_fixture_parent(id) DEFERRABLE INITIALLY DEFERRED,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT;
    INSERT INTO member_scope_read_audit (rowid, organization_id, actor_hash, recorded_at, returned_count)
      SELECT rowid, organization_id, actor_hash, recorded_at, returned_count FROM member_audit_fixture_original;
    DROP TABLE member_audit_fixture_original;
    COMMIT;
  `)

  const parents = db.prepare('SELECT id FROM member_audit_fixture_parent').all()
  // Only the inspection connection bypasses FK enforcement while setting up the fault.
  db.exec('PRAGMA foreign_keys = OFF')
  try {
    db.exec('DELETE FROM member_audit_fixture_parent')
  } finally {
    db.exec('PRAGMA foreign_keys = ON')
  }

  return () => {
    const insert = db.prepare('INSERT INTO member_audit_fixture_parent VALUES (?)')
    for (const { id } of parents) insert.run(id)
  }
}
