import test from 'node:test'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { verifyClientAuditReplay } from './tests/client-audit-replay.mjs'

test('replays a synthetic client audit chain without Cargo', async () => {
  const samples = [
    { event: 0, module: 'core.link' },
    { event: 8, module: 'files.manager', summary: [42, 2] },
    { event: 3, module: 'policy.org', peer: '0'.repeat(32), session: '0'.repeat(32) },
    { event: 2, module: 'terminal', reason: 4 },
    { event: 1, module: 'core.link' },
  ]
  const records = []
  for (let index = 0; index < 35; index++) {
    records.push(makeAuditRecord(records.at(-1)?.hash, {
      ...samples[index % samples.length], timestamp: 1_700_000_000 + index,
    }))
  }
  await verifyClientAuditReplay(records)
})
