import { fail } from './validation.mjs'

export function createCodeObserver(db, clockForward, writeOne) {
  const readClock = db.prepare('SELECT observed_at FROM enrollment_code_clock WHERE singleton = 1')
  const saveClock = db.prepare(`
    INSERT INTO enrollment_code_clock VALUES (1, ?)
    ON CONFLICT (singleton) DO UPDATE SET observed_at = excluded.observed_at
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  function prepareCleanup(predicate) {
    const count = db.prepare(`SELECT COUNT(*) AS count FROM enrollment_code WHERE ${predicate}`)
    const clear = db.prepare(`UPDATE enrollment_code SET digest = NULL WHERE ${predicate}`)
    return (...params) => {
      const expected = count.get(...params).count
      const before = totalChanges.get().count
      const { changes } = clear.run(...params)
      const after = totalChanges.get().count
      if (Number(changes) !== expected || after - before !== expected || count.get(...params).count !== 0) {
        fail(503, 'unavailable')
      }
    }
  }

  const expire = prepareCleanup('digest IS NOT NULL AND expires_at <= ?')
  const invalidateAll = prepareCleanup('digest IS NOT NULL')

  return function observe(now) {
    const forward = clockForward(now)
    const expectedClock = forward ? now : readClock.get()?.observed_at
    if (forward) {
      writeOne(saveClock, now)
      expire(now)
    } else {
      invalidateAll()
    }
    if (readClock.get()?.observed_at !== expectedClock) fail(503, 'unavailable')
    return forward
  }
}
