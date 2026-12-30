import { DatabaseSync } from 'node:sqlite'
import { host, operator, openHostController } from './support-host-fixture.mjs'

// Only the fixture parent supplies the existing test database and stop ID.
if (!process.connected) throw new Error('fixture IPC required')
process.once('message', async ({ path, id }) => {
  const db = new DatabaseSync(path)
  let close
  try {
    const support = openHostController(db)
    let denied
    try {
      close = support.connectHostFixture(host, 'relay')
    } catch (error) {
      denied = error.code
    }
    const result = await support.settleHostStop(operator, host, 'relay', id)
    process.send({ denied: denied ?? null, result })
  } finally {
    await close?.()
    db.close()
    process.disconnect()
  }
})
