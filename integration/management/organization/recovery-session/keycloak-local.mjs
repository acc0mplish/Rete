import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { createKeycloakRecovery } from './idp.mjs'

const ISSUER = 'https://localhost:8443/realms/rete-test'
const TOKEN_ENDPOINT = `${ISSUER}/protocol/openid-connect/token`
const CLIENT_ID = 'recovery-test'
const SECRET_PATH = '/fixture/client-secret'
const SUBJECT = '11111111-1111-4111-8111-111111111111'
const UNKNOWN_SUBJECT = '6f1c0a7e-3b2d-4c8f-9a11-0d5e7b2c4a90'
const RECIPIENT = 'user@example.invalid'
const SMTP_HOST = '127.0.0.1'
const SMTP_PORT = 2525
const REQUEST_TIMEOUT_MS = 5_000
const MAIL_WAIT_MS = 10_000
const SETTLE_MS = 300
const OVERALL_TIMEOUT_MS = 30_000
const SOCKET_IDLE_MS = 15_000
const MAX_RESPONSE_BYTES = 65_536
const MAX_LINE_BYTES = 16_384
const MAX_MESSAGE_BYTES = 1_048_576
const MAX_CONNECTIONS = 16
const MAX_ACCEPTED = 16
const MAX_OUTPUT_BYTES = 65_536

async function readBoundedText(response, limit) {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > limit) {
        await reader.cancel()
        throw new Error('token-response-too-large')
      }
      chunks.push(Buffer.from(value))
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function accessToken() {
  let secret
  try {
    secret = (await readFile(SECRET_PATH, 'utf8')).trim()
  } catch {
    throw new Error('client-secret-unavailable')
  }
  if (!secret || secret.length > 4096 || /[\s\x00-\x1f\x7f]/.test(secret)) {
    throw new Error('client-secret-invalid')
  }
  let response
  try {
    response = await fetch(TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials', client_id: CLIENT_ID, client_secret: secret,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch {
    throw new Error('token-request-failed')
  }
  try {
    if (response.redirected || (response.status >= 300 && response.status < 400) || response.status !== 200) {
      await response.body?.cancel().catch(() => {})
      throw new Error('token-request-failed')
    }
    const body = JSON.parse(await readBoundedText(response, MAX_RESPONSE_BYTES))
    const token = body?.access_token
    if (typeof token !== 'string' || !/^[\x21-\x7E]{1,8192}$/.test(token)) {
      throw new Error('token-response-invalid')
    }
    return token
  } catch (error) {
    if (['token-request-failed', 'token-response-too-large', 'token-response-invalid'].includes(error?.message)) {
      throw error
    }
    throw new Error('token-response-invalid')
  }
}

function startSmtpSink() {
  let accepted = 0
  const sockets = new Set()
  const server = createServer({ allowHalfOpen: false }, socket => {
    const state = { mail: false, rcpt: false, data: false, closing: false, overflow: false, bytes: 0 }
    socket.on('error', () => {})
    if (sockets.size >= MAX_CONNECTIONS) {
      socket.end('421 4.7.0 Too many connections\r\n', () => socket.destroy())
      return
    }
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.setEncoding('latin1')
    socket.setTimeout(SOCKET_IDLE_MS, () => close('421 4.4.2 Idle timeout\r\n'))

    const reply = text => {
      if (!state.closing && !socket.destroyed) socket.write(text)
    }
    const close = text => {
      if (state.closing) return
      state.closing = true
      if (!socket.destroyed) socket.end(text)
    }
    const reset = () => {
      state.mail = state.rcpt = state.overflow = false
      state.bytes = 0
    }
    const finishData = () => {
      state.data = false
      if (state.overflow || state.bytes > MAX_MESSAGE_BYTES) {
        reply('552 5.3.4 Message too large or malformed\r\n')
      } else if (accepted >= MAX_ACCEPTED) {
        reply('452 4.3.1 Too many messages\r\n')
      } else {
        accepted += 1
        reply('250 2.0.0 OK\r\n')
      }
      reset()
    }
    const handleCommand = (line, overlong) => {
      if (overlong) return reply('500 5.5.2 Line too long\r\n')
      const text = line.trim()
      if (!text) return reply('500 5.5.2 Empty command\r\n')
      const cut = text.search(/[ \t]/)
      const verb = (cut < 0 ? text : text.slice(0, cut)).toUpperCase()
      const arg = cut < 0 ? '' : text.slice(cut + 1).trim()
      if (verb === 'EHLO' || verb === 'HELO') { reset(); return reply('250 localhost\r\n') }
      if (verb === 'MAIL') {
        if (state.mail) return reply('503 5.5.1 MAIL already given\r\n')
        const match = /^FROM:\s*<([^<>\s]*)>(?:\s+\S+)*$/i.exec(arg)
        if (!match || match[1].length > 320) return reply('501 5.5.2 Bad MAIL FROM\r\n')
        reset()
        state.mail = true
        return reply('250 2.1.0 OK\r\n')
      }
      if (verb === 'RCPT') {
        if (!state.mail) return reply('503 5.5.1 Need MAIL command\r\n')
        if (state.rcpt) return reply('552 5.5.2 Too many recipients\r\n')
        const match = /^TO:\s*<([^<>\s]+)>(?:\s+\S+)*$/i.exec(arg)
        if (!match || match[1].length > 320) return reply('501 5.5.2 Bad RCPT TO\r\n')
        if (match[1].toLowerCase() !== RECIPIENT) return reply('550 5.1.1 Unknown recipient\r\n')
        state.rcpt = true
        return reply('250 2.1.5 OK\r\n')
      }
      if (verb === 'DATA') {
        if (!state.mail || !state.rcpt) return reply('503 5.5.1 Need RCPT command\r\n')
        state.data = true
        state.overflow = false
        state.bytes = 0
        return reply('354 End data with <CR><LF>.<CR><LF>\r\n')
      }
      if (verb === 'RSET') { reset(); return reply('250 2.0.0 OK\r\n') }
      if (verb === 'NOOP') return reply('250 2.0.0 OK\r\n')
      if (verb === 'QUIT') return close('221 2.0.0 Bye\r\n')
      if (verb === 'AUTH') return reply('502 5.7.0 AUTH not supported\r\n')
      if (verb === 'VRFY') return reply('252 2.0.0 Cannot VRFY\r\n')
      reply('502 5.5.1 Command not recognized\r\n')
    }

    let pending = ''
    let discarding = false
    socket.on('data', chunk => {
      if (state.closing) return
      pending += chunk
      for (;;) {
        const newline = pending.indexOf('\n')
        if (newline < 0) break
        let line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        const overlong = discarding || line.length > MAX_LINE_BYTES
        discarding = false
        if (state.data) {
          if (line === '.') {
            finishData()
          } else if (!state.overflow) {
            const size = state.bytes + line.length + 2
            if (overlong || size > MAX_MESSAGE_BYTES) state.overflow = true
            else state.bytes = size
          }
        } else {
          handleCommand(line, overlong)
        }
        if (state.closing) return
      }
      if (pending.length > MAX_LINE_BYTES) {
        discarding = true
        pending = ''
        if (state.data) state.overflow = true
      }
      if (socket.writableLength > MAX_OUTPUT_BYTES) close('421 4.7.0 Output queue too long\r\n')
    })
    reply('220 localhost ESMTP\r\n')
  })
  server.on('error', () => {})
  return new Promise((resolve, reject) => {
    const onListenError = () => reject(new Error('smtp-listen-failed'))
    server.once('error', onListenError)
    server.listen(SMTP_PORT, SMTP_HOST, () => {
      server.off('error', onListenError)
      resolve({
        accepted: () => accepted,
        async close() {
          for (const socket of sockets) socket.destroy()
          sockets.clear()
          if (!server.listening) return
          await new Promise(done => server.close(() => done()))
        },
      })
    })
  })
}

async function waitFor(check, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (check()) return true
    if (Date.now() >= deadline) return false
    await delay(25)
  }
}

async function main() {
  let sink
  const timeout = setTimeout(() => {
    console.error('keycloak-local: failed (overall-timeout)')
    process.exit(1)
  }, OVERALL_TIMEOUT_MS)
  try {
    sink = await startSmtpSink()
    const token = await accessToken()
    const recovery = createKeycloakRecovery({ issuer: ISSUER, accessToken: () => token })
    const known = await recovery.send({
      issuer: ISSUER, subject: SUBJECT, expiresAt: Date.now() + 300_000,
    })
    assert.equal(known, true, 'known-user-send-failed')
    assert.equal(await waitFor(() => sink.accepted() >= 1, MAIL_WAIT_MS), true, 'synthetic-mail-missing')
    assert.equal(sink.accepted(), 1, 'synthetic-mail-count-mismatch')
    await delay(SETTLE_MS)
    assert.equal(sink.accepted(), 1, 'duplicate-synthetic-mail')
    const unknown = await recovery.send({
      issuer: ISSUER, subject: UNKNOWN_SUBJECT, expiresAt: Date.now() + 300_000,
    })
    assert.equal(unknown, false, 'unknown-user-not-refused')
    await delay(SETTLE_MS)
    assert.equal(sink.accepted(), 1, 'unknown-user-sent-mail')
    const closing = sink
    sink = undefined
    await closing.close()
    clearTimeout(timeout)
    console.log('keycloak-local: ok (one synthetic recovery mail accepted; unknown user refused)')
  } catch (error) {
    const message = typeof error?.message === 'string' && /^[a-z][a-z0-9-]{1,63}$/.test(error.message)
      ? error.message : 'failed'
    console.error(`keycloak-local: ${message}`)
    process.exitCode = 1
  } finally {
    clearTimeout(timeout)
    try {
      await sink?.close()
    } catch {
      process.exitCode = 1
    }
  }
}
if (import.meta.main) await main()
