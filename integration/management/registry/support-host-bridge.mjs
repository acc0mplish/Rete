import { fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { fail } from './validation.mjs'

const fixturePath = fileURLToPath(new URL('../tests/support-host-peer.mjs', import.meta.url))

export function launchSupportHost(binding = { organizationId: 'fixture', generation: 1, sessionId: 'fixture', instance: randomUUID() }) {
  const child = fork(fixturePath, [], {
    execArgv: [], env: {}, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  })
  const samples = new Set()
  let release
  let closing
  let released
  let timer
  let pending
  let sendingStop = false
  let offline = false
  let exited = false

  function finish(reply) {
    if (!pending) return
    const { resolve, timer } = pending
    pending = undefined
    clearTimeout(timer)
    resolve(reply)
  }

  function unavailable() {
    offline = true
    finish(null)
  }

  const exit = new Promise(resolve => {
    function settle(event, code, signal) {
      if (exited) return
      exited = true
      unavailable()
      clearTimeout(timer)
      const outcome = { event, code, signal }
      try { release?.(peer, outcome) } catch { /* Failed evidence writes retain the claim. */ }
      resolve(outcome)
    }
    // IPC disconnect can leave an ignored-stdio fork without a close event.
    child.once('exit', (code, signal) => settle('exit', code, signal))
    child.once('close', (code, signal) => settle('close', code, signal))
    child.on('error', error => {
      if (child.pid === undefined) settle('spawn-error', error.code, null)
      else unavailable()
    })
  })
  child.once('disconnect', unavailable)
  child.on('message', message => {
    if (!message || !Object.keys(binding).every(key => message[key] === binding[key])) return
    if (closing && message.type === 'released' && message.attempt === closing) {
      released = closing
      disconnect()
      return
    }
    if (!live() || !pending || message?.type !== 'cleaned' ||
        message.stopId !== pending.stopId || message.attempt !== pending.attempt ||
        !Number.isInteger(message.discarded) || message.discarded < 0 || message.discarded > 3) return
    finish(message)
  })

  function live() {
    return !offline && child.connected && child.exitCode === null && child.signalCode === null
  }

  function send(message, complete = () => {}) {
    try {
      child.send(message, error => {
        complete()
        if (error) unavailable()
      })
    } catch {
      complete()
      unavailable()
    }
  }

  function disconnect() {
    clearTimeout(timer)
    if (child.connected) child.disconnect()
  }

  send({ type: 'bind', ...binding })
  const peer = {
    instance: binding.instance,
    onRelease(callback) { release = callback },
    releaseReceipt: () => released,
    live,
    exited: () => exited,
    closed: exit,
    close() {
      if (closing || exited) return exit
      unavailable()
      closing = randomUUID()
      if (child.connected) {
        timer = setTimeout(disconnect, 2000)
        send({ type: 'release', ...binding, attempt: closing })
      }
      return exit
    },
    requireSample(kind) {
      if (!live()) fail(409, 'host-unavailable')
      if (samples.has(kind)) fail(409, 'host-sample-pending')
    },
    sample(kind, frame) {
      samples.add(kind)
      send({ type: 'sample', ...binding, kind, bytes: Array.from(frame) })
      if (!live()) fail(409, 'host-unavailable')
    },
    stop(stopId, timeoutMs, begin = randomUUID) {
      if (!live()) return Promise.resolve(null)
      if (pending || sendingStop) fail(409, 'host-stop-in-flight')
      const attempt = begin()
      return new Promise(resolve => {
        const timer = setTimeout(() => finish(null), timeoutMs)
        pending = { stopId, attempt, resolve, timer }
        sendingStop = true
        send({ type: 'stop', ...binding, stopId, attempt }, () => { sendingStop = false })
      })
    },
  }
  return peer
}
