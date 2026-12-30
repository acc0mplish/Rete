import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIncidentWorkflow } from './registry/incident-workflow.mjs'

export const scope = { organization: 'org-a', site: 'north' }

export function incident(id, overrides = {}) {
  return { ...scope, id, source: 'api', deviceId: null, ...overrides }
}

export function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

export function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'incident-workflow-'))
  const path = join(directory, 'incidents.sqlite')
  const opened = []
  const events = []
  const grants = new Map()
  let at = 1_000
  const add = (ref, organization, sites, role = 'admin') =>
    grants.set(ref, { actor: ref, login: ref + '-login', organization, sites, role })
  add('admin', 'org-a', ['north', 'south'])
  add('north', 'org-a', ['north'])
  add('south', 'org-a', ['south'])
  add('other', 'org-b', ['north'])
  add('viewer', 'org-a', ['north'], 'viewer')

  const start = () => {
    const workflow = createIncidentWorkflow({
      path,
      clock: () => at,
      resolve: ref => grants.get(ref) ?? null,
      readRecovery: options.readRecovery ?? (() => null),
      async deliver(event) {
        events.push(event)
        let timeout
        try {
          return await Promise.race([
            options.deliver ? options.deliver(event) : true,
            new Promise((_, reject) => {
              timeout = setTimeout(() => reject(new Error('fixture deadline')), 1_000)
            }),
          ])
        } finally {
          clearTimeout(timeout)
        }
      },
    })
    opened.push(workflow)
    return workflow
  }

  t.after(() => {
    for (const workflow of opened) workflow.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { workflow: start(), start, path, events, grants, at: value => { at = value } }
}
