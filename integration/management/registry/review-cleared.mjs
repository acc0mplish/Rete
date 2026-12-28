import { fail } from './validation.mjs'

export function assertReviewCleared(db, id) {
  const hasTable = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = ?")
  if (hasTable.get('enrollment_proof') &&
      db.prepare('SELECT 1 FROM main.enrollment_proof WHERE id = ? LIMIT 1').get(id)) {
    fail(503, 'unavailable')
  }
  if (hasTable.get('enrollment_code') &&
      db.prepare('SELECT 1 FROM main.enrollment_code WHERE id = ? AND digest IS NOT NULL LIMIT 1').get(id)) {
    fail(503, 'unavailable')
  }
}
