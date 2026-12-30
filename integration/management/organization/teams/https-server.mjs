import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { fstatSync } from 'node:fs'
import https from 'node:https'
import { setup } from './checks-fixture.mjs'
import { serveTeam } from './https-handler.mjs'
import { createTlsMaterial, loadAssets } from './https-material.mjs'

const host = '127.0.0.1'
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; " +
  "connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

function writeControl(message) {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve())
  })
}

async function readControl(fixture) {
  let pending = ''
  for await (const chunk of process.stdin) {
    const lines = (pending + chunk.toString('latin1')).split('\n')
    pending = lines.pop()
    if (pending.length > 7) throw new Error('Invalid control input')
    for (const line of lines) {
      if (line !== 'revoke' && line !== 'revoke\r') throw new Error('Invalid control input')
      await fixture.revokeDirectory()
      await writeControl({ status: 204 })
    }
  }
  if (pending !== '') throw new Error('Incomplete control input')
}

function responder(fixture, assets, bootstrap, origin, apiPath, serveApi) {
  const authority = new URL(origin).host
  let bootstrapState = 'pending'
  return async (req, res) => {
    const hosts = req.headersDistinct.host
    if (hosts?.length !== 1 || hosts[0] !== authority) return res.writeHead(403).end()

    const nonce = req.headersDistinct['x-rete-bootstrap']
    if (nonce !== undefined && (req.method !== 'GET' || req.url !== '/')) {
      return res.writeHead(403).end()
    }
    if (req.url === apiPath) {
      return await serveApi(req, res, origin, fixture.endpoint)
    }

    const asset = assets.get(req.url)
    if (!asset || req.method !== 'GET') return res.writeHead(404).end()
    const lengths = req.headersDistinct['content-length']
    if (req.headersDistinct['transfer-encoding'] ||
        (lengths && (lengths.length !== 1 || lengths[0] !== '0'))) {
      return res.writeHead(400).end()
    }

    if (bootstrapState !== 'issued' || nonce !== undefined) {
      if (bootstrapState !== 'pending' || req.url !== '/' || nonce?.length !== 1) {
        return res.writeHead(403).end()
      }
      const candidate = Buffer.from(nonce[0])
      if (candidate.length !== bootstrap.length || !timingSafeEqual(candidate, bootstrap)) {
        return res.writeHead(403).end()
      }
      bootstrapState = 'claimed'
      bootstrap.fill(0)
      const session = await fixture.cookie()
      if (res.destroyed) throw new Error('Bootstrap connection closed')
      res.setHeader('Set-Cookie', session + '; Path=/; Secure; HttpOnly; SameSite=Strict')
      bootstrapState = 'issued'
    }

    res.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': asset.body.length,
      'Content-Security-Policy': csp,
    }).end(asset.body)
  }
}

async function run(directory, scopedDevices) {
  const cleanups = []
  const t = { after: callback => cleanups.push(callback) }
  const sockets = new Set()
  const requests = new Set()
  let server
  let respond
  let finish
  let stopped = false
  const done = new Promise(resolve => { finish = resolve })
  const stop = (failed = false) => {
    if (failed) process.exitCode = 1
    if (stopped) return
    stopped = true
    for (const socket of sockets) socket.destroy()
    finish()
  }
  const fail = () => stop(true)
  const terminate = () => stop()
  process.stdout.on('error', fail)
  process.once('SIGTERM', terminate)
  process.once('SIGINT', terminate)

  try {
    const assets = await loadAssets(directory)
    const { key, cert, pin } = await createTlsMaterial(t)
    let apiPath = '/synthetic/organization/teams'
    let serveApi = serveTeam
    let createFixture = setup
    if (scopedDevices) {
      const { serveDevices } = await import('./https-handler.mjs')
      const { deviceHttpsFixture } = await import('../scoped-devices/fixture.mjs')
      if (typeof serveDevices !== 'function') throw new Error('Missing device HTTPS handler')
      apiPath = '/synthetic/organization/devices'
      serveApi = serveDevices
      createFixture = deviceHttpsFixture
    }
    const fixture = await createFixture(t)
    if (stopped) return

    const bootstrap = Buffer.from(randomBytes(32).toString('base64url'))
    server = https.createServer({ key, cert }, (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      const request = respond(req, res).catch(fail)
      requests.add(request)
      void request.then(() => requests.delete(request))
    })
    server.on('connection', socket => {
      if (stopped) socket.destroy()
      else {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      }
    })
    server.on('checkContinue', req => req.destroy())
    server.on('checkExpectation', req => req.destroy())
    server.on('error', fail)
    const listening = once(server, 'listening')
    server.listen(0, host)
    await listening
    if (stopped) return

    const origin = `https://${host}:${server.address().port}`
    respond = responder(fixture, assets, bootstrap, origin, apiPath, serveApi)
    await writeControl({ origin, pin, bootstrap: bootstrap.toString(), now: fixture.clock() })
    const control = readControl(fixture).then(terminate, fail)
    await done
    process.stdin.destroy()
    await control
  } catch {
    fail()
  } finally {
    stop()
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    await Promise.allSettled(requests)
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch {
        process.exitCode = 1
      }
    }
    process.removeListener('SIGTERM', terminate)
    process.removeListener('SIGINT', terminate)
  }
}

try {
  const scopedDevices = process.argv.length === 4 && process.argv[3] === '--scoped-devices'
  if ((process.argv.length !== 3 && !scopedDevices) ||
      !fstatSync(0).isFIFO() || !fstatSync(1).isFIFO()) {
    throw new Error('Expected private control pipes and fixture asset directory')
  }
  await run(process.argv[2], scopedDevices)
} catch {
  process.exitCode = 1
}
