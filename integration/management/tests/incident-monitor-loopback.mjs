import { once } from 'node:events'
import { createServer, request } from 'node:http'

const host = '127.0.0.1'
const timeout = 1_000

async function receiver(t, route, status, received) {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/incident') {
      res.writeHead(404).end()
      return
    }
    let size = 0
    const chunks = []
    req.on('data', chunk => {
      size += chunk.length
      if (size > 1024) req.destroy()
      else chunks.push(chunk)
    })
    req.on('error', () => res.destroy())
    req.on('end', () => {
      received.push({
        route, contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      })
      res.writeHead(status).end()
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

export async function monitorWebhooks(t, primaryStatus) {
  const received = []
  const ports = {
    primary: await receiver(t, 'primary', primaryStatus, received),
    fallback: await receiver(t, 'fallback', 204, received),
  }
  function deliver(event) {
    if (!Object.hasOwn(ports, event.route)) return false
    const body = JSON.stringify(event)
    return new Promise(resolve => {
      const req = request({
        hostname: host, port: ports[event.route], path: '/incident', method: 'POST', agent: false,
        signal: AbortSignal.timeout(timeout),
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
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
  return { deliver, received }
}
