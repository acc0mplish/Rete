import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { command, setup } from './checks-fixture.mjs'
import { noLeaks } from './checks-wire.mjs'

export async function createTeamReceipt(t) {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const read = await fixture.read(cookie)
  assert.equal(read.status, 200)
  const assign = await fixture.change(cookie, command(read.body, 'assign', 'inside'))
  assert.equal(assign.status, 200)
  const edit = await fixture.change(cookie, command(assign.body, 'edit', 'Sample alias'))
  assert.equal(edit.status, 200)
  const denial = await fixture.change(cookie, command(edit.body, 'assign', 'outside'))
  assert.equal(denial.status, 403)
  const receipt = { read: read.body, assign: assign.body, edit: edit.body, deniedStatus: denial.status }
  noLeaks(receipt, [cookie.split('=')[1]])
  return receipt
}

async function main() {
  const cleanups = []
  let receipt
  try {
    receipt = await createTeamReceipt({ after: cleanup => cleanups.push(cleanup) })
  } finally {
    const results = await Promise.allSettled(cleanups.reverse().map(async cleanup => cleanup()))
    assert.ok(results.every(result => result.status === 'fulfilled'))
  }
  process.stdout.write(JSON.stringify(receipt) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch {
    process.stderr.write('Synthetic team receipt failed.\n')
    process.exitCode = 1
  }
}
