import { projectFeatures } from './features.mjs'
import { requireReportWrite } from './report-write.mjs'

export function reconcileFeatures(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_features (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      features TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_frontend_build (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      frontend_build TEXT NOT NULL
    ) STRICT;
  `)
  for (const table of ['report_features', 'report_frontend_build']) {
    db.exec(`
      DELETE FROM ${table}
      WHERE NOT EXISTS (
        SELECT 1 FROM assignment AS a
        JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
        WHERE a.binding = ${table}.binding AND i.sequence = ${table}.sequence
          AND i.active = 1 AND i.received_at IS NOT NULL
      )
    `)
  }
}

export function createFeatureStore(db, devices) {
  const find = db.prepare(`
    SELECT f.features, b.frontend_build, i.received_at
    FROM assignment AS a
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
    LEFT JOIN report_features AS f ON f.binding = a.binding AND f.sequence = i.sequence
    LEFT JOIN report_frontend_build AS b ON b.binding = a.binding AND b.sequence = i.sequence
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
  const saveBuild = db.prepare(`
    INSERT INTO report_frontend_build (binding, sequence, frontend_build) VALUES (?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence, frontend_build = excluded.frontend_build
  `)
  const removeBuild = db.prepare('DELETE FROM report_frontend_build WHERE binding = ?')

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
      if (snapshot?.features != null) {
        return projectFeatures(JSON.parse(snapshot.features), snapshot.received_at)
      }
      if (snapshot?.frontend_build != null) {
        const { profile, terminal, clipboard } = JSON.parse(snapshot.frontend_build)
        return { frontendBuild: { profile, terminal, clipboard, receivedAt: snapshot.received_at } }
      }
      return undefined
    },
    write(binding, sequence, features, frontendBuild) {
      if (features === undefined) remove.run(binding)
      else requireReportWrite(save.run(binding, sequence, JSON.stringify(features)))
      if (frontendBuild === undefined) removeBuild.run(binding)
      else requireReportWrite(saveBuild.run(binding, sequence, JSON.stringify(frontendBuild)))
    },
  }
}
