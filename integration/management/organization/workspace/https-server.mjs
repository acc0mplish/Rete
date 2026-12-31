import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { fstatSync } from 'node:fs'
import https from 'node:https'
import { serveReportControl } from '../report-control/web.mjs'
import { serveRole } from '../role-withdrawal/web.mjs'
import { dutiesPath, serveDuties } from './duties-http.mjs'
import { createWorkspaceFixture } from './fixture.mjs'
import { sessionPath } from './session-headers.mjs'
import { createWorkspaceSession } from './session-http.mjs'
import { createVaultPolicyStore } from './vault-policy.mjs'
import { serveVaultPolicy } from './vault-policy-http.mjs'
import { vaultPolicyPath } from './vault-policy-wire.mjs'
import { serveDevices, serveTeam } from '../teams/https-handler.mjs'
import { createTlsMaterial, loadAssets } from '../teams/https-material.mjs'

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

function responder(fixture, assets, bootstrap, origin) {
  const authority = new URL(origin).host
  const workspaceSession = createWorkspaceSession(fixture, origin)
  const vaultPolicy = createVaultPolicyStore()
  let bootstrapState = 'pending'
  return async (req, res) => {
    if (req.url?.split('?', 1)[0] === dutiesPath) {
      return await serveDuties(req, res, origin, fixture.workspaceDuty)
    }
    if (req.url?.split('?', 1)[0] === vaultPolicyPath) {
      return await serveVaultPolicy(req, res, origin, fixture.workspaceDuty, vaultPolicy)
    }
    const hosts = req.headersDistinct.host
    if (hosts?.length !== 1 || hosts[0] !== authority) return res.writeHead(403).end()

    const nonce = req.headersDistinct['x-rete-bootstrap']
    if (nonce !== undefined && (req.method !== 'GET' || req.url !== '/')) {
      return res.writeHead(403).end()
    }
    if (req.url === sessionPath) return await workspaceSession.serve(req, res)
    if (req.url === '/synthetic/organization/teams') {
      return await serveTeam(req, res, origin, fixture.teamEndpoint)
    }
    if (req.url === '/synthetic/organization/devices') {
      return await serveDevices(req, res, origin, fixture.deviceEndpoint)
    }
    if (req.method === 'POST' && req.url === '/synthetic/organization/roles') {
      return await serveRole(req, res, origin, fixture.roleEndpoint)
    }

    if (req.method === 'POST' && req.url === '/synthetic/organization/report-control') {
      return await serveReportControl(req, res, origin, fixture.reportEndpoint)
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
      bootstrap.fill(0)
      res.setHeader('Set-Cookie', workspaceSession.launchCookie())
      bootstrapState = 'issued'
    }

    res.writeHead(200, {
      'Content-Type': asset.type,
      'Content-Length': asset.body.length,
      'Content-Security-Policy': csp,
    }).end(asset.body)
  }
}

async function run(directory, duty) {
  const cleanups = []
  const t = { after: callback => cleanups.push(callback) }
  const sockets = new Set()
  const requests = new Set()
  let server
  let respond
  let expiry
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
    const fixture = await createWorkspaceFixture(t, { duty })
    if (stopped) return

    const bootstrap = Buffer.from(randomBytes(32).toString('base64url'))
    const onRequest = (req, res) => {
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      const request = respond(req, res).catch(fail)
      requests.add(request)
      void request.then(() => requests.delete(request))
    }
    server = https.createServer({ key, cert }, onRequest)
    server.setTimeout(10_000, socket => socket.destroy())
    server.on('connection', socket => {
      if (stopped) socket.destroy()
      else {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
      }
    })
    const onExpectation = (req, res) => {
      if (req.url === sessionPath || req.url?.split('?', 1)[0] === dutiesPath) onRequest(req, res)
      else req.destroy()
    }
    server.on('checkContinue', onExpectation)
    server.on('checkExpectation', onExpectation)
    server.on('error', fail)
    const listening = once(server, 'listening')
    server.listen(0, host)
    await listening
    if (stopped) return

    const origin = `https://${host}:${server.address().port}`
    respond = responder(fixture, assets, bootstrap, origin)
    await writeControl({ origin, pin, bootstrap: bootstrap.toString(), now: Date.now() })
    expiry = setTimeout(terminate, 360_000)
    const control = readControl(fixture).then(terminate, fail)
    await done
    process.stdin.destroy()
    await control
  } catch {
    fail()
  } finally {
    clearTimeout(expiry)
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
  const [, , directory, duty = 'admin'] = process.argv
  if (!directory || process.argv.length > 4 || !['admin', 'roster', 'devices'].includes(duty) ||
      !fstatSync(0).isFIFO() || !fstatSync(1).isFIFO()) {
    throw new Error('Expected private control pipes and fixture asset directory')
  }
  await run(directory, duty)
} catch {
  process.exitCode = 1
}
