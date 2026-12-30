import { validateDeviceCommand } from './endpoint.mjs'

// Commands contain only string keys and string values. Match those tokens after
// JSON.parse checks the full grammar, then compare decoded keys for uniqueness.
export function parseDeviceCommand(body) {
  try {
    const command = JSON.parse(body)
    validateDeviceCommand(command)
    const keys = new Set()
    for (const [, token, colon] of body.matchAll(/("(?:[^"\\]|\\.)*")(?:[\t\r\n ]*(:))?/g)) {
      if (!colon) continue
      const decoded = JSON.parse(token)
      if (keys.has(decoded)) return
      keys.add(decoded)
    }
    if (keys.size === Object.keys(command).length) return command
  } catch {
    return undefined
  }
}
