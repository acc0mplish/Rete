import { createLocalIncidentMonitor, heartbeatSources } from '../registry/incident-monitor.mjs'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIncidentWorkflow } from '../registry/incident-workflow.mjs'
import { monitorWebhooks } from './incident-monitor-loopback.mjs'

export const scope = Object.freeze({ organization: 'org-a', site: 'north' })
export const origin = 100_000

export async function monitorFixture(t, { primaryStatus = 204 } = {}) {
  const webhooks = await monitorWebhooks(t, primaryStatus)
  const directory = mkdtempSync(join(tmpdir(), 'rete-incident-monitor-'))
  let workflow
  let monitor
  t.after(async () => {
    try {
      workflow?.close()
    } finally {
      try {
        await monitor?.close()
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
    }
  })
  let at = origin
  const grants = new Map([
    ['operator', { ...scope, sites: ['north'], actor: 'operator', login: 'first', role: 'admin' }],
    ['south', { ...scope, sites: ['south'], actor: 'south', login: 'first', role: 'admin' }],
    ['other', { organization: 'org-b', sites: ['north'], actor: 'other', login: 'first', role: 'admin' }],
    ['viewer', { ...scope, sites: ['north'], actor: 'viewer', login: 'first', role: 'viewer' }],
  ])
  const start = () => createIncidentWorkflow({
    path: join(directory, 'workflow.sqlite'),
    clock: () => at,
    resolve: ref => grants.get(ref),
    deliver: webhooks.deliver,
    readRecovery: () => null,
    monitor,
  })
  monitor = await createLocalIncidentMonitor(scope)
  workflow = start()
  return {
    ...webhooks,
    grants,
    get monitor() { return monitor },
    get workflow() { return workflow },
    at(elapsed) { at = origin + elapsed },
    pulse(exclude = []) {
      for (const source of heartbeatSources) {
        if (!exclude.includes(source)) monitor.heartbeat(source, at)
      }
    },
    sample: (ref = 'operator') => workflow.sample(ref),
    tick: () => workflow.tick('operator'),
    read: id => workflow.read('operator', id),
    async restart(generation) {
      workflow.close()
      await monitor.close()
      monitor = await createLocalIncidentMonitor(scope)
      monitor.setGeneration(generation)
      workflow = start()
    },
  }
}
