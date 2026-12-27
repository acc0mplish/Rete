import { projectFeatures } from './features.mjs'

export function reconcileFeatures(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_features (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      features TEXT NOT NULL
    ) STRICT;
    DELETE FROM report_features
    WHERE NOT EXISTS (
      SELECT 1 FROM assignment AS a
      JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
      WHERE a.binding = report_features.binding AND i.sequence = report_features.sequence
        AND i.active = 1 AND i.received_at IS NOT NULL
    );
  `)
}

export function createFeatureStore(db, devices) {
  const find = db.prepare(`
    SELECT f.features, i.received_at
    FROM assignment AS a
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
    JOIN report_features AS f ON f.binding = a.binding AND f.sequence = i.sequence
    WHERE a.id = ? AND a.site = ? AND a.generation = ? AND i.sequence = ?
      AND i.active = 1 AND i.received_at IS NOT NULL
  `)
  const findStatuses = db.prepare(`
    SELECT a.id, json_extract(f.features, ?) AS status
    FROM json_each(?) AS requested
    JOIN assignment AS a ON a.id = json_extract(requested.value, '$.id')
      AND a.site = json_extract(requested.value, '$.site')
      AND a.generation = json_extract(requested.value, '$.generation')
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
    LEFT JOIN report_features AS f ON f.binding = a.binding AND f.sequence = i.sequence
      AND i.received_at IS NOT NULL
    WHERE i.active = 1
  `)
  const save = db.prepare(`
    INSERT INTO report_features (binding, sequence, features) VALUES (?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence, features = excluded.features
  `)
  const remove = db.prepare('DELETE FROM report_features WHERE binding = ?')

  return {
    readStatuses(ids, feature) {
      if (!ids.length) return new Map()
      const path = '$.modules.' + JSON.stringify(feature)
      const requested = ids.map(id => {
        const { site, generation } = devices.get(id)
        return { id, site, generation }
      })
      return new Map(findStatuses.all(path, JSON.stringify(requested)).map(({ id, status }) => [id, status]))
    },
    read(id, site, generation, sequence) {
      const snapshot = find.get(id, site, generation, sequence)
      return snapshot && projectFeatures(JSON.parse(snapshot.features), snapshot.received_at)
    },
    write(binding, sequence, features) {
      if (features === undefined) remove.run(binding)
      else save.run(binding, sequence, JSON.stringify(features))
    },
  }
}
