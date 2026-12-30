import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { fixture, incoming } from '../oidc-fixture.mjs'

// Run the existing signed issuer's handler through Fetch without opening a socket.
export async function signedIssuer(t) {
  const originalServer = https.createServer
  const originalFetch = globalThis.fetch
  let handler
  https.createServer = (_tls, callback) => {
    handler = callback
    const server = new EventEmitter()
    server.listen = () => queueMicrotask(() => server.emit('listening'))
    server.address = () => ({ port: 19443 })
    return server
  }
  syncBuiltinESMExports()
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== 'https://localhost:19443') throw new Error('Unexpected fixture request')
    const req = incoming(request.method, url.pathname + url.search, Object.fromEntries(request.headers))
    const body = Buffer.from(await request.arrayBuffer())
    req[Symbol.asyncIterator] = async function* () { yield body }
    let status
    let headers
    let payload
    await handler(req, {
      writeHead(code, fields) {
        status = code
        headers = fields
        return this
      },
      end(value) { payload = value },
    })
    return new Response(payload, { status, headers })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  try {
    return await fixture(t)
  } finally {
    https.createServer = originalServer
    syncBuiltinESMExports()
  }
}
