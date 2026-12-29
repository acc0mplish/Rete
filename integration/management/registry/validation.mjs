import { validFeatures } from './features.mjs'
import { validPolicyObservation } from './policy-observation.mjs'
import { validPreflight } from './preflight.mjs'
import { validRelayObservation } from './relay-observation-input.mjs'
import { validTrustObservation } from './trust-rollout-config.mjs'

const idPattern = /^[A-Za-z0-9_-]{1,64}$/
const siteIdPattern = /^[\p{L}\p{M}\p{N} _-]{1,64}$/u
const reportFields = ['id', 'generation', 'sequence', 'os', 'version']
const platforms = ['windows', 'macos', 'linux']

// SemVer, including the prerelease and build forms used by package metadata.
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

export function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

export function isDeviceId(id) {
  return typeof id === 'string' && idPattern.test(id)
}

export function isSiteId(id) {
  return typeof id === 'string' && siteIdPattern.test(id) && id.trim() !== ''
}

export function validPlannedAssets(assets, sites, devices) {
  if (assets === undefined) return true
  if (!Array.isArray(assets)) return false
  const ids = new Set()
  for (const asset of assets) {
    if (asset === null || typeof asset !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(asset)) ||
        Reflect.ownKeys(asset).length !== 3 ||
        !['id', 'site', 'name'].every(key => Object.hasOwn(asset, key)) ||
        !isDeviceId(asset.id) || !sites.has(asset.site) ||
        typeof asset.name !== 'string' || asset.name.trim() === '' ||
        devices.has(asset.id) || ids.has(asset.id)) {
      return false
    }
    ids.add(asset.id)
  }
  return true
}

function isVersion(value) {
  if (typeof value !== 'string' || value.length > 128) return false
  const match = versionPattern.exec(value)
  return Boolean(match && !match[4]?.split('.').some(part => /^0[0-9]+$/.test(part)))
}

export function validVersionTargets(targets) {
  if (targets === undefined) return true
  return targets !== null && typeof targets === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(targets)) &&
    Reflect.ownKeys(targets).every(os => platforms.includes(os) && isVersion(targets[os]))
}

function validFrontendBuild(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === 3 &&
    ['profile', 'terminal', 'clipboard'].every(key => Object.hasOwn(value, key)) &&
    ['full', 'controller', 'agent'].includes(value.profile) &&
    typeof value.terminal === 'boolean' && typeof value.clipboard === 'boolean' &&
    (value.profile !== 'agent' || !value.clipboard)
}

export function validDesktopBuild(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === 6 &&
    ['schemaVersion', 'version', 'os', 'profile', 'terminalExcluded', 'microphoneExcluded']
      .every(key => Object.hasOwn(value, key)) &&
    value.schemaVersion === 1 && isVersion(value.version) &&
    platforms.includes(value.os) && ['full', 'controller', 'agent'].includes(value.profile) &&
    typeof value.terminalExcluded === 'boolean' && typeof value.microphoneExcluded === 'boolean'
}

export function validReportEvidence(body) {
  const hasFeatures = Object.hasOwn(body, 'features')
  const hasFrontendBuild = Object.hasOwn(body, 'frontendBuild')
  const hasDesktopBuild = Object.hasOwn(body, 'desktopBuild')
  const hasPreflight = Object.hasOwn(body, 'preflight')
  const hasPolicyObservation = Object.hasOwn(body, 'policyObservation')
  const hasRelayObservation = Object.hasOwn(body, 'relayObservation')
  const hasTrustObservation = Object.hasOwn(body, 'trustObservation')
  const buildFields = Number(hasFeatures) + Number(hasFrontendBuild) + Number(hasDesktopBuild)
  const extraFields = buildFields + Number(hasPreflight) + Number(hasPolicyObservation) +
    Number(hasRelayObservation) + Number(hasTrustObservation)
  return buildFields <= 1 &&
    Reflect.ownKeys(body).length === reportFields.length + extraFields &&
    (!hasFeatures || validFeatures(body.features)) &&
    (!hasFrontendBuild || validFrontendBuild(body.frontendBuild)) &&
    (!hasDesktopBuild || (validDesktopBuild(body.desktopBuild) &&
      body.desktopBuild.os === body.os && body.desktopBuild.version === body.version)) &&
    (!hasPreflight || validPreflight(body.os, body.preflight)) &&
    (!hasPolicyObservation || validPolicyObservation(body.policyObservation)) &&
    (!hasRelayObservation || validRelayObservation(body.relayObservation)) &&
    (!hasTrustObservation || validTrustObservation(body.trustObservation))
}

export function validReport(body) {
  return body !== null && typeof body === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(body)) &&
    reportFields.every(field => Object.hasOwn(body, field)) &&
    isDeviceId(body.id) && Number.isSafeInteger(body.generation) && body.generation >= 1 &&
    Number.isSafeInteger(body.sequence) && body.sequence >= 1 &&
    platforms.includes(body.os) && isVersion(body.version) && validReportEvidence(body)
}

export function validateReport(body) {
  if (!validReport(body)) fail(400, 'invalid-report')
}

export function validateReadiness(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 3 ||
      !['id', 'generation', 'localSequence'].every(key => Object.hasOwn(body, key)) ||
      !isDeviceId(body.id) || !Number.isSafeInteger(body.generation) || body.generation < 1 ||
      (body.localSequence !== null && (!Number.isSafeInteger(body.localSequence) ||
        body.localSequence < 1 || body.localSequence >= Number.MAX_SAFE_INTEGER))) {
    fail(400, 'invalid-readiness')
  }
}

export function readinessState(saved, localSequence) {
  if (saved.report_suspended) return 'suspended'
  if (localSequence === null) return saved.sequence === 0 ? 'initial' : 'behind'
  if (localSequence < saved.sequence) return 'behind'
  if (localSequence === saved.sequence) return 'current'
  return 'ahead'
}

// JSON.parse has already accepted the syntax. Track decoded keys per object.
export function hasDuplicateJsonKeys(source) {
  const objects = []
  for (const [token, key] of source.matchAll(/("(?:[^"\\]|\\.)*")(?=\s*:)|"(?:[^"\\]|\\.)*"|[{}]/gs)) {
    if (token === '{') objects.push(new Set())
    else if (token === '}') objects.pop()
    else if (key !== undefined) {
      const keys = objects.at(-1)
      const name = JSON.parse(key)
      if (keys.has(name)) return true
      keys.add(name)
    }
  }
  return false
}
