import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { DatabaseSync } from 'node:sqlite'

export const heartbeatSources = Object.freeze(['worker', 'collector', 'relay'])
export const monitorSources = Object.freeze(['api', 'database', ...heartbeatSources])
export const observationMaxAge = 15_000
const host = '127.0.0.1'
const deadline = 1_000
const validCounter = value => Number.isSafeInteger(value) && value >= 0

// Local composition root. The API destination and database belong to this instance.
export async function createLocalIncidentMonitor({ organization, site }) {
  const scope = Object.freeze({ organization, site })
  const instance = randomUUID()
  const beats = new Map()
  const pending = new Map()
  let generation = 0
  let generationVersion = 0
  let collection = true
  let collectionVersion = 0
  let apiStatus = 204
  let db = new DatabaseSync(':memory:')
  let closed = false
  const server = createServer((req, res) => {
    res.writeHead(req.method === 'GET' && req.url === '/health' ? apiStatus : 404).end()
  })
  server.setTimeout(deadline, socket => socket.destroy())
  try {
    const listening = once(server, 'listening', { signal: AbortSignal.timeout(deadline) })
    server.listen(0, host)
    await listening
  } catch (error) {
    server.close()
    db.close()
    throw error
  }
  const port = server.address().port

  function apiHealthy() {
    return new Promise(resolve => {
      const req = request({
        hostname: host, port, method: 'GET', path: '/health', agent: false,
        signal: AbortSignal.timeout(deadline),
      }, res => {
        res.on('error', () => resolve(false))
        res.on('close', () => resolve(false))
        res.on('end', () => resolve(res.complete && res.statusCode === 204))
        res.resume()
      })
      req.on('error', () => resolve(false))
      req.end()
    })
  }

  function databaseHealthy() {
    try {
      return db?.prepare('SELECT 1 AS healthy').get().healthy === 1
    } catch {
      return false
    }
  }

  return Object.freeze({
    scope,
    setApiHealthy: healthy => { apiStatus = healthy === true ? 204 : 503 },
    disconnectDatabase() {
      db?.close()
      db = null
    },
    reconnectDatabase() {
      if (closed) throw new Error('incident-unavailable')
      db ??= new DatabaseSync(':memory:')
    },
    setCollection(available) {
      collection = available === true
      collectionVersion++
    },
    setGeneration(value) {
      if (!validCounter(value)) throw new Error('incident-invalid')
      if (value !== generation) {
        generationVersion++
        beats.clear()
        pending.clear()
      }
      generation = value
    },
    heartbeat(source, at, epoch = generation) {
      if (!heartbeatSources.includes(source) || !validCounter(at) || !validCounter(epoch)) {
        throw new Error('incident-invalid')
      }
      if (epoch !== generation) return
      if (at <= (beats.get(source)?.at ?? -1)) return
      // The trusted cutoff is only known when collection starts.
      if (!pending.has(source)) pending.set(source, new Set())
      pending.get(source).add(at)
    },
    isCurrent(observation) {
      return !closed && observation.generationVersion === generationVersion &&
        observation.collectionVersion === collectionVersion
    },
    async observe(at) {
      if (closed) throw new Error('incident-unavailable')
      if (!validCounter(at)) throw new Error('incident-invalid')
      const epoch = generation
      const epochVersion = generationVersion
      const available = collection
      const version = collectionVersion
      const heartbeatAt = {}
      const observed = Object.fromEntries(heartbeatSources.map(source => {
        let beat = beats.get(source)
        const candidates = pending.get(source)
        if (candidates && (!beat || at >= beat.at)) {
          let latest = -1
          for (const time of candidates) {
            if (time <= at && time > latest) latest = time
          }
          pending.delete(source)
          // Preserve the ordering fence, but never replay pre-gap evidence.
          if (latest >= 0) {
            beat = { at: latest, known: true }
            beats.set(source, beat)
          } else if (beat) {
            beat.known = false
          }
        }
        const health = !beat?.known || beat.at > at
          ? 'unknown'
          : at - beat.at <= observationMaxAge ? 'healthy' : 'down'
        if (health === 'healthy') heartbeatAt[source] = beat.at
        return [source, health]
      }))
      if (available) {
        observed.database = databaseHealthy() ? 'healthy' : 'down'
        observed.api = await apiHealthy() ? 'healthy' : 'down'
      }
      if (closed || epochVersion !== generationVersion) throw new Error('incident-unavailable')
      return {
        generation: epoch, generationVersion: epochVersion, collectionVersion: version,
        continuity: [instance, epochVersion, version].join(':'),
        at, available: available && version === collectionVersion,
        observed, heartbeatAt,
      }
    },
    async close() {
      if (closed) return
      closed = true
      try {
        db?.close()
      } finally {
        const stopped = new Promise((resolve, reject) => {
          server.close(error => error ? reject(error) : resolve())
        })
        server.closeAllConnections()
        await stopped
      }
    },
  })
}
