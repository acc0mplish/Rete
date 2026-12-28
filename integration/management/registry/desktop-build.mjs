import { requireReportWrite } from './report-write.mjs'
import { fail, validDesktopBuild } from './validation.mjs'

export function reconcileDesktopBuild(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_desktop_build (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      desktop_build TEXT NOT NULL
    ) STRICT;
    DELETE FROM report_desktop_build
    WHERE NOT EXISTS (
      SELECT 1 FROM assignment AS a
      JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
      WHERE a.binding = report_desktop_build.binding AND i.sequence = report_desktop_build.sequence
        AND i.active = 1 AND i.received_at IS NOT NULL
    );
  `)
}

export function createDesktopBuildStore(db) {
  const current = `
    SELECT a.id, a.binding, b.desktop_build, i.os, i.version, i.received_at AS receivedAt,
      (b.sequence IS NOT i.sequence OR i.received_at IS NULL
        OR f.binding IS NOT NULL OR front.binding IS NOT NULL OR h.feature_modules IS NOT NULL
        OR h.binding IS NULL OR h.os IS NOT i.os OR h.version IS NOT i.version
        OR h.received_at IS NOT i.received_at
        OR EXISTS (
          SELECT 1 FROM report_history AS newer
          WHERE newer.binding = a.binding AND newer.sequence > i.sequence
        )) AS conflict
    FROM assignment AS a
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
    JOIN report_desktop_build AS b ON b.binding = a.binding
    LEFT JOIN report_features AS f ON f.binding = b.binding AND f.sequence = b.sequence
    LEFT JOIN report_frontend_build AS front ON front.binding = b.binding AND front.sequence = b.sequence
    LEFT JOIN report_history AS h ON h.binding = b.binding AND h.sequence = b.sequence
    WHERE i.active = 1
  `
  const reported = `${current} AND b.sequence = i.sequence AND i.received_at IS NOT NULL`
  const find = db.prepare(`${reported} AND a.id = ? AND a.site = ? AND a.generation = ? AND i.sequence = ?`)
  const findMany = db.prepare(`${reported} AND a.id IN (SELECT value FROM json_each(?))`)
  const findBindings = db.prepare(`${current} AND a.binding IN (SELECT value FROM json_each(?))`)
  const save = db.prepare(`
    INSERT INTO report_desktop_build (binding, sequence, desktop_build) VALUES (?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence, desktop_build = excluded.desktop_build
  `)
  const remove = db.prepare('DELETE FROM report_desktop_build WHERE binding = ?')
  const exists = db.prepare('SELECT 1 FROM report_desktop_build WHERE binding = ?')

  function validate(snapshot) {
    if (snapshot.conflict) fail(503, 'unavailable')
    let build
    try {
      build = JSON.parse(snapshot.desktop_build)
    } catch {
      fail(503, 'unavailable')
    }
    if (!validDesktopBuild(build) || build.os !== snapshot.os || build.version !== snapshot.version) {
      fail(503, 'unavailable')
    }
    return build
  }

  return {
    read(id, site, generation, sequence) {
      const snapshot = find.get(id, site, generation, sequence)
      if (snapshot) return { ...validate(snapshot), receivedAt: snapshot.receivedAt }
    },
    readIds(ids) {
      if (!ids.length) return new Set()
      return new Set(findMany.all(JSON.stringify(ids)).map(snapshot => {
        validate(snapshot)
        return snapshot.id
      }))
    },
    readBindings(bindings) {
      return new Map(findBindings.all(JSON.stringify(bindings)).map(snapshot =>
        [snapshot.binding, { ...validate(snapshot), receivedAt: snapshot.receivedAt }]))
    },
    write(binding, sequence, desktopBuild) {
      if (desktopBuild !== undefined) {
        requireReportWrite(save.run(binding, sequence, JSON.stringify(desktopBuild)))
      } else {
        const result = remove.run(binding)
        if (result.changes !== 0 || exists.get(binding)) requireReportWrite(result)
      }
    },
  }
}
