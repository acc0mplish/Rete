import { isDeviceId } from '../../registry/validation.mjs'
import { record } from '../role-withdrawal/validation.mjs'

const bindingFields = ['organizationId', 'deviceId', 'scopeRevision']
const writeFields = [...bindingFields, 'revision']
const observationFields = [...bindingFields, 'generation', 'suspended', 'revision']

function lowerHex(value, length) {
  return typeof value === 'string' && value.length === length && /^[a-f0-9]+$/.test(value)
}

export function validReportAction(action) {
  return action === 'inspect' || action === 'suspend' || action === 'resume'
}

export function parseReportCommand(action, source) {
  if (!validReportAction(action) || typeof source !== 'string' || source.length > 4096) return
  try {
    const inspect = action === 'inspect'
    const { organizationId, deviceId, scopeRevision, revision } =
      record(JSON.parse(source), inspect ? bindingFields : writeFields, 400)
    if (!isDeviceId(organizationId) || !isDeviceId(deviceId) || !lowerHex(scopeRevision, 32) ||
        (!inspect && !lowerHex(revision, 64))) return
    const binding = { organizationId, deviceId, scopeRevision }
    const command = inspect ? binding : { ...binding, revision }
    if (JSON.stringify(command) === source) return command
  } catch {
    return undefined
  }
}

export function reportObservation(action, command, value) {
  try {
    const observation = record(value, observationFields)
    if (Object.keys(observation).some((key, index) => key !== observationFields[index]) ||
        bindingFields.some(key => observation[key] !== command[key])) return
    const { generation, suspended, revision } = observation
    if (!Number.isSafeInteger(generation) || generation <= 0 ||
        typeof suspended !== 'boolean' || !lowerHex(revision, 64)) return
    if (action !== 'inspect' &&
        (suspended !== (action === 'suspend') || revision === command.revision)) return
    return observation
  } catch {
    return undefined
  }
}
