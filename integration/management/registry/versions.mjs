export const versionStates = ['below', 'met', 'unknown', 'unconfigured']

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function compareNumeric(left, right) {
  return compare(left.length, right.length) || compare(left, right)
}

function splitVersion(version) {
  const [precedence] = version.split('+', 1)
  const start = precedence.indexOf('-')
  if (start === -1) return [precedence.split('.'), []]
  return [precedence.slice(0, start).split('.'), precedence.slice(start + 1).split('.')]
}

export function compareVersions(left, right) {
  const [leftCore, leftPrerelease] = splitVersion(left)
  const [rightCore, rightPrerelease] = splitVersion(right)
  for (let index = 0; index < leftCore.length; index++) {
    const order = compareNumeric(leftCore[index], rightCore[index])
    if (order !== 0) return order
  }

  const releaseOrder = compare(leftPrerelease.length === 0, rightPrerelease.length === 0)
  if (releaseOrder !== 0) return releaseOrder
  for (let index = 0; index < Math.min(leftPrerelease.length, rightPrerelease.length); index++) {
    const leftId = leftPrerelease[index]
    const rightId = rightPrerelease[index]
    const leftNumeric = /^[0-9]+$/.test(leftId)
    const rightNumeric = /^[0-9]+$/.test(rightId)
    const typeOrder = compare(rightNumeric, leftNumeric)
    const order = typeOrder || (leftNumeric ? compareNumeric(leftId, rightId) : compare(leftId, rightId))
    if (order !== 0) return order
  }
  return compare(leftPrerelease.length, rightPrerelease.length)
}

export function projectVersionTarget(row, targets) {
  const target = targets[row.os] ?? null
  if (row.lastReportAt === null) return { target, state: 'unknown' }
  if (target === null) return { target, state: 'unconfigured' }
  return { target, state: compareVersions(row.version, target) < 0 ? 'below' : 'met' }
}
