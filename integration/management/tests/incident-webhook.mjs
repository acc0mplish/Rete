// Synthetic acceptance fixture. Both webhook receivers bind ephemeral loopback ports.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createIncidentWorkflow } from '../registry/incident-workflow.mjs'

const host = '127.0.0.1'
const timeout = 1_000
const maxBodyBytes = 1_024
const initialTime = Date.UTC(2026, 0, 1)
const ref = 'synthetic-grant'
const scope = { organization: 'synthetic-org', site: 'synthetic-site' }
const grant = {
  organization: scope.organization,
  sites: [scope.site],
  actor: 'synthetic-admin',
  role: 'admin',
}

async function receiver(t, route, statusFor, received) {
  let count = 0
  const server = createServer({ requestTimeout: timeout, headersTimeout: timeout }, (req, res) => {
    if (req.method !== 'POST' || req.url !== '/incident') {
      res.writeHead(404).end()
      return
    }
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > maxBodyBytes) {
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', () => res.destroy())
    req.on('end', () => {
      received.push({
        route,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(statusFor(++count)).end()
    })
  })
  server.setTimeout(timeout, socket => socket.destroy())
  t.after(async () => {
    if (!server.listening) return
    const closed = new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve())
    })
    server.closeAllConnections()
    await closed
  })
  const listening = once(server, 'listening', { signal: AbortSignal.timeout(timeout) })
  server.listen(0, host)
  await listening
  return server.address().port
}

function post(port, event) {
  const body = JSON.stringify(event)
  return new Promise(resolve => {
    const req = request({
      hostname: host,
      port,
      path: '/incident',
      method: 'POST',
      agent: false,
      signal: AbortSignal.timeout(timeout),
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    }, res => {
      res.on('error', () => resolve(false))
      res.on('close', () => resolve(false))
      res.on('end', () => resolve(res.complete && res.statusCode === 204))
      res.resume()
    })
    req.on('error', () => resolve(false))
    req.end(body)
  })
}

export async function incidentFixture(t, { primary = () => 204, fallback = () => 204 } = {}) {
  const received = []
  const ports = {
    primary: await receiver(t, 'primary', primary, received),
    fallback: await receiver(t, 'fallback', fallback, received),
  }
  const directory = mkdtempSync(join(tmpdir(), 'rete-incident-webhook-'))
  let workflow
  let now = initialTime
  const dependencies = {
    path: join(directory, 'workflow.sqlite'),
    clock: () => now,
    resolve: requestedRef => requestedRef === ref ? grant : null,
    deliver: async event => {
      if (event.route !== 'primary' && event.route !== 'fallback') return false
      return post(ports[event.route], event)
    },
    readRecovery: () => null,
  }
  t.after(() => {
    try {
      workflow?.close()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })
  workflow = createIncidentWorkflow(dependencies)
  return {
    received,
    initialTime,
    open: (id, source) => workflow.open(ref, { id, ...scope, source, deviceId: null }),
    read: id => workflow.read(ref, id),
    acknowledge: id => workflow.acknowledge(ref, id),
    tick: () => workflow.tick(ref),
    setElapsed: elapsed => { now = initialTime + elapsed },
    reopen() {
      workflow.close()
      workflow = undefined
      workflow = createIncidentWorkflow(dependencies)
    },
  }
}

export function assertWebhook(record, incident, attempt) {
  assert.equal(record.route, attempt.route)
  assert.equal(record.contentType, 'application/json')
  assert.ok(Number.isInteger(attempt.attempt) && attempt.attempt > 0)
  assert.deepEqual(JSON.parse(record.body), {
    id: incident.id,
    source: incident.source,
    route: attempt.route,
    attempt: attempt.attempt,
  })
}
