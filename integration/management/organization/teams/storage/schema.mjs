import { catalogBinding, decodeOverlay, maxOverlays, maxPayload, requireState } from './codec.mjs'

export const auditLimit = 256
const schemaVersion = 2

// This namespace can coexist with other management tables in main. Every
// persistence transaction checks the complete namespace before touching rows.
const tables = {
  team_roster_state: `CREATE TABLE team_roster_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    schema_version INTEGER NOT NULL CHECK (schema_version = ${schemaVersion}),
    organization_id TEXT NOT NULL,
    catalog_generation INTEGER NOT NULL CHECK (catalog_generation >= 0),
    catalog_digest TEXT NOT NULL,
    catalog_binding TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    overlay_count INTEGER NOT NULL CHECK (overlay_count BETWEEN 0 AND ${maxOverlays}),
    audit_count INTEGER NOT NULL CHECK (audit_count BETWEEN 0 AND ${auditLimit})
  ) STRICT`,
  team_roster_overlays: `CREATE TABLE team_roster_overlays (
    account_id TEXT PRIMARY KEY NOT NULL,
    payload BLOB NOT NULL CHECK (length(payload) BETWEEN 1 AND ${maxPayload})
  ) STRICT`,
  team_roster_audit: `CREATE TABLE team_roster_audit (
    revision INTEGER PRIMARY KEY CHECK (revision > 0),
    action TEXT NOT NULL CHECK (action IN ('assign', 'edit')),
    status INTEGER NOT NULL CHECK (status = 200)
  ) STRICT`,
}

export function checkSchema(db, organizationId, initialize = false) {
  const definitions = Object.entries(tables)
  const objects = db.prepare(`
    SELECT CASE WHEN length(name) <= 64 THEN name END AS name, type,
           CASE WHEN length(sql) <= 4096 THEN sql END AS sql
    FROM main.sqlite_schema
    WHERE (lower(name) GLOB 'team_roster_*' OR lower(tbl_name) GLOB 'team_roster_*')
      AND (type <> 'index' OR sql IS NOT NULL)
    LIMIT 4
  `).all()
  if (initialize && objects.length === 0) {
    for (const [, sql] of definitions) db.exec(sql)
    db.prepare('INSERT INTO main.team_roster_state VALUES (1, ?, ?, 0, ?, ?, 0, 0, 0)')
      .run(schemaVersion, organizationId, '', catalogBinding(organizationId, 0, ''))
    return
  }
  requireState(objects.length === definitions.length && definitions.every(([name, sql]) =>
    objects.some(object => object.name === name && object.type === 'table' && object.sql === sql)))
}

export function readState(db, organizationId) {
  const markers = db.prepare(`
    SELECT catalog_generation,
           CASE WHEN length(CAST(catalog_digest AS BLOB)) <= 64 THEN catalog_digest END AS catalog_digest,
           CASE WHEN length(CAST(catalog_binding AS BLOB)) = 64 THEN catalog_binding END AS catalog_binding,
           singleton, schema_version, revision, overlay_count, audit_count,
           CASE WHEN length(CAST(organization_id AS BLOB)) <= 256 THEN organization_id END AS organization_id
    FROM main.team_roster_state LIMIT 2
  `).all()
  const state = markers[0]
  requireState(markers.length === 1 && state.singleton === 1 && state.schema_version === schemaVersion &&
    state.organization_id === organizationId && Number.isSafeInteger(state.revision) && state.revision >= 0 &&
    Number.isInteger(state.overlay_count) && state.overlay_count >= 0 && state.overlay_count <= maxOverlays &&
    Number.isInteger(state.audit_count) && state.audit_count >= 0 && state.audit_count <= auditLimit &&
    state.audit_count <= state.revision)

  const { catalog_generation: generation, catalog_digest: catalogDigest } = state
  requireState(Number.isSafeInteger(generation) && generation >= 0 &&
    (generation === 0 ? state.revision === 0 && catalogDigest === '' :
      typeof catalogDigest === 'string' && /^[a-f0-9]{64}$/.test(catalogDigest)) &&
    state.catalog_binding === catalogBinding(organizationId, generation, catalogDigest))

  const rows = db.prepare(`
    SELECT CASE WHEN length(CAST(account_id AS BLOB)) <= 256 THEN account_id END AS account_id,
           CASE WHEN length(payload) <= ${maxPayload} THEN payload END AS payload
    FROM main.team_roster_overlays LIMIT ?
  `).all(state.overlay_count + 1)
  requireState(rows.length === state.overlay_count && (!rows.length || state.revision > 0))
  const overlays = new Map()
  for (const { account_id, payload } of rows) {
    requireState(!overlays.has(account_id))
    overlays.set(account_id, decodeOverlay(account_id, payload))
  }

  const events = db.prepare(`
    SELECT revision, CASE WHEN length(CAST(action AS BLOB)) <= 16 THEN action END AS action, status
    FROM main.team_roster_audit ORDER BY revision LIMIT ?
  `).all(state.audit_count + 1)
  requireState(events.length === state.audit_count)
  let previous = 0
  for (const { revision, action, status } of events) {
    requireState(Number.isSafeInteger(revision) && revision > previous && revision <= state.revision &&
      (action === 'assign' || action === 'edit') && status === 200)
    previous = revision
  }
  return { revision: state.revision, overlays, rows, events, generation, catalogDigest }
}
