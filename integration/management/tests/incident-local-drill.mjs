import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { createLocalIncidentMonitor } from '../registry/incident-monitor.mjs'
import { createIncidentWorkflow } from '../registry/incident-workflow.mjs'

const host = '127.0.0.1'
const ioTimeout = 1_000
const ref = Symbol('local incident drill grant')
export const scope = Object.freeze({ organization: 'drill-org', site: 'drill-site' })
const grant = Object.freeze({ ...scope, sites: [scope.site], actor: 'drill-admin', role: 'admin' })
export const failedPrimary = source => source === 'api' || source === 'worker'

async function receiver(t, route, arrivals) {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/incident') {
      res.writeHead(404).end()
      return
    }
    let body = ''
    req.setEncoding('utf8')
    req.on('data', chunk => {
      body += chunk
      if (body.length > 1024) req.destroy()
    })
    req.on('error', () => res.destroy())
    req.on('end', () => {
      const at = performance.now()
      let event
      try {
        event = JSON.parse(body)
      } catch {
        res.writeHead(400).end()
        return
      }
      const status = route === 'primary' && failedPrimary(event?.source) ? 503 : 204
      arrivals.push({ route, event, at, status, contentType: req.headers['content-type'] })
      res.writeHead(status).end()
    })
  })
  server.setTimeout(ioTimeout, socket => socket.destroy())
  t.after(async () => {
    const closed = new Promise(resolve => server.close(resolve))
    server.closeAllConnections()
    await closed
  })
  const ready = once(server, 'listening', { signal: AbortSignal.timeout(ioTimeout) })
  server.listen(0, host)
  await ready
  return server.address().port
}

function post(port, event) {
  const body = JSON.stringify(event)
  return new Promise(resolve => {
    const req = request({
      hostname: host, port, path: '/incident', method: 'POST', agent: false,
      signal: AbortSignal.timeout(ioTimeout),
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, res => {
      res.on('end', () => resolve(res.complete && res.statusCode === 204))
      res.on('close', () => resolve(false))
      res.on('error', () => resolve(false))
      res.resume()
    })
    req.on('error', () => resolve(false))
    req.end(body)
  })
}

export async function incidentLocalDrill(t, { webhooks = false, readRecovery = () => null } = {}) {
  const arrivals = []
  const ports = webhooks ? {
    primary: await receiver(t, 'primary', arrivals),
    fallback: await receiver(t, 'fallback', arrivals),
  } : {}
  const directory = mkdtempSync(join(tmpdir(), 'rete-incident-drill-'))
  const path = join(directory, 'incident.sqlite')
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
  monitor = await createLocalIncidentMonitor(scope)
  const start = () => createIncidentWorkflow({
    path, monitor, readRecovery, clock: Date.now,
    resolve: candidate => candidate === ref ? grant : null,
    deliver(event) {
      return Object.hasOwn(ports, event.route) ? post(ports[event.route], event) : false
    },
  })
  workflow = start()
  return {
    monitor, path, arrivals,
    sample: () => workflow.sample(ref),
    tick: () => workflow.tick(ref),
    open: (id, source, deviceId = null) => workflow.open(ref, { ...scope, id, source, deviceId }),
    read: id => workflow.read(ref, id),
    readWithoutGrant: id => workflow.read(undefined, id),
    resolve: id => workflow.resolveIncident(ref, id),
    reopen() {
      workflow.close()
      workflow = start()
    },
  }
}
