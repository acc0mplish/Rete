export function parseTags(input, invalid) {
  if (!Array.isArray(input) || input.length > 10) invalid()
  const tags = new Set()
  for (const raw of input) {
    if (typeof raw !== 'string' || /[,\p{Cc}\p{Cs}]/u.test(raw)) invalid()
    const tag = raw.trim().normalize('NFC')
    if (!tag || [...tag].length > 32 || tags.has(tag)) invalid()
    tags.add(tag)
  }
  return [...tags]
}

export function migrateTags(db) {
  // Keep legacy assignment INSERTs valid and clean up even through older connections.
  db.exec(`
    CREATE TABLE IF NOT EXISTS assignment_tags (
      binding TEXT PRIMARY KEY,
      tags TEXT NOT NULL
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS assignment_tags_rebind
    AFTER UPDATE OF binding, site, generation ON assignment
    WHEN OLD.binding <> NEW.binding OR OLD.site <> NEW.site OR OLD.generation <> NEW.generation
    BEGIN
      DELETE FROM assignment_tags WHERE binding IN (OLD.binding, NEW.binding);
    END;
    CREATE TRIGGER IF NOT EXISTS assignment_tags_delete
    AFTER DELETE ON assignment
    BEGIN
      DELETE FROM assignment_tags WHERE binding = OLD.binding;
    END;
  `)
}
