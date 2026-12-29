import { unavailable } from './enrollment-hold-audit.mjs'
import { bindingGuards } from './enrollment-hold-guards.mjs'

// Compatibility only. The marker carries no authority. Never call it from SQL:
// older connections still need to prepare their statements and send reports.
const marker = 'rete_enrollment_generation_v1'
const prefix = 'enrollment_hold_writer_'
const generation = 'enrollment_hold_generation_v1'
const codeGeneration = 'enrollment_hold_codes_v1'
const legacyWriter = `NOT EXISTS (
      SELECT 1 FROM enrollment_hold_state WHERE singleton = 1 AND sequence = 0 AND paused = 0
    ) AND NOT EXISTS (
      SELECT 1 FROM pragma_function_list WHERE name = '${marker}' AND narg = 0
    )`

function group(name, tables) {
  // Anchor each installation outside the protected tables so dropping a table
  // and all its triggers cannot look like first-time feature enablement.
  const schema = new Map([[name, `CREATE INDEX ${name} ON organization (id)`]])
  for (const table of tables) {
    for (const operation of ['INSERT', 'UPDATE', 'DELETE']) add(schema, table, operation)
  }
  return schema
}

function add(schema, table, operation, condition = '1', timing = 'BEFORE') {
  const name = `${prefix}${table}_${operation.toLowerCase()}`
  schema.set(name, `CREATE TRIGGER ${name} ${timing} ${operation} ON ${table}
    WHEN (${condition}) AND ${legacyWriter}
    BEGIN SELECT RAISE(ABORT, 'enrollment-paused'); END`)
}

const core = group(generation, [
  'enrollment_review', 'enrollment_review_audit', 'enrollment_proof', 'enrollment_proof_audit',
  'enrollment_code_config', 'used_certificate',
])
for (const { table, operation, condition, timing } of bindingGuards) {
  add(core, table, operation, condition, timing)
}
// Sequence-zero migrations can rebuild these history tables. Seal them with
// the first hold, in the same transaction as the durable sequence change.
const history = new Map()
add(history, 'enrollment_hold_audit', 'INSERT')
add(history, 'enrollment_event', 'INSERT', "NEW.kind <> 'retired'")
add(history, 'enrollment_event', 'UPDATE')
add(history, 'enrollment_event', 'DELETE')
const status = new Map()
for (const operation of ['INSERT', 'UPDATE', 'DELETE']) add(status, 'enrollment_code_status_audit', operation)
const codeTables = ['enrollment_code', 'enrollment_code_clock', 'enrollment_code_audit']
const codes = group(codeGeneration, codeTables)

function inventory(db) {
  const names = [generation, codeGeneration, ...codeTables]
  const rows = db.prepare(`SELECT name, sql FROM main.sqlite_schema
    WHERE lower(name) GLOB '${prefix}*' OR name IN (${names.map(() => '?')})`).all(...names)
  return new Map(rows.map(row => [row.name, row.sql]))
}

export function beginWriterVersion(db, rebuildingAssignment) {
  if (!db.isTransaction) unavailable()
  db.function(marker, () => 1)
  const initial = inventory(db)
  const upgrade = !initial.has(generation)
  if (upgrade && [...initial.keys()].some(name => !codeTables.includes(name))) unavailable()
  const hadCodes = codeTables.some(table => initial.has(table))
  const held = () => db.prepare('SELECT sequence > 0 AS held FROM enrollment_hold_state WHERE singleton = 1').get()?.held
  const assignment = name => name.startsWith(prefix + 'assignment_')
  let starting = true

  function check() {
    if (starting && upgrade) return
    const saved = inventory(db)
    const hasCodes = saved.has(codeGeneration)
    for (const table of codeTables) {
      if (saved.has(table) !== hasCodes) unavailable()
      saved.delete(table)
    }
    const expected = hasCodes ? [core, codes] : [core]
    if (held()) {
      expected.push(history)
      if (hasCodes) expected.push(status)
    }
    for (const schema of expected) {
      for (const [name, sql] of schema) {
        if (starting && rebuildingAssignment && assignment(name)) continue
        if (saved.get(name) !== sql) unavailable()
        saved.delete(name)
      }
    }
    if (saved.size) unavailable()
  }

  function install(schema) {
    for (const sql of schema.values()) db.exec(sql)
  }

  function firstHold() {
    if (!db.isTransaction) unavailable()
    install(history)
    if (inventory(db).has('enrollment_code')) install(status)
  }

  function finish() {
    if (!starting || !db.isTransaction) unavailable()
    for (const [name, sql] of core) {
      if (upgrade || (rebuildingAssignment && assignment(name))) db.exec(sql)
    }
    if ((upgrade || !hadCodes) && inventory(db).has('enrollment_code')) {
      install(codes)
      if (!upgrade && held()) install(status)
    }
    if (upgrade && held()) firstHold()
    starting = false
    check()
  }

  return { check, finish, firstHold }
}
