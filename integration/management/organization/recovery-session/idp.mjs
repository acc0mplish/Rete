const defaultTimeoutMs = 5_000
const maxLifespanSeconds = 600
const maxResponseLength = 65_536
const realmPattern = /^((?:\/[A-Za-z0-9][A-Za-z0-9._-]*)*)\/realms\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})$/
const subjectPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const tokenPattern = /^[\x21-\x7E]{1,8192}$/
const emailPattern = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

function invalid() {
  throw Object.assign(new Error('invalid-keycloak-recovery'), {
    status: 400, code: 'invalid-keycloak-recovery',
  })
}

function parseIssuer(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512 ||
      value.includes('?') || value.includes('#')) return null
  let url
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' ||
      url.search !== '' || url.hash !== '' || url.href !== value) return null
  const match = realmPattern.exec(url.pathname)
  if (!match) return null
  const [, prefix, realm] = match
  return Object.freeze({
    realm,
    userBase: `${url.origin}${prefix}/admin/realms/${realm}/users`,
  })
}

function validEmail(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 254 &&
    !value.endsWith('.') && !value.includes('..') && emailPattern.test(value)
}

function eligibleUser(user, subject) {
  if (!user || typeof user !== 'object' || Array.isArray(user)) return false
  if (user.id !== subject || user.enabled !== true || user.emailVerified !== true) return false
  if (!validEmail(user.email)) return false
  const { federationLink, federatedIdentities } = user
  if (federationLink !== undefined && federationLink !== null && federationLink !== '') return false
  if (federatedIdentities !== undefined && federatedIdentities !== null &&
      (!Array.isArray(federatedIdentities) || federatedIdentities.length > 0)) return false
  return true
}

function withDeadline(run, timeoutMs) {
  return new Promise((resolve, reject) => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      try {
        controller.abort()
      } catch {}
      reject(new Error('timeout'))
    }, timeoutMs)
    Promise.resolve()
      .then(() => run(controller.signal))
      .then(
        value => {
          clearTimeout(timer)
          resolve(value)
        },
        () => {
          clearTimeout(timer)
          reject(new Error('request-failed'))
        },
      )
  })
}

function isRedirect(response) {
  return Boolean(response.redirected === true || response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400))
}

// Keycloak hosted account recovery: sends the built-in UPDATE_PASSWORD action
// email through the Admin REST API. It never edits, disables or deletes the
// account and never touches MFA credentials or required actions.
export function createKeycloakRecovery(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) invalid()
  const {
    issuer,
    accessToken,
    fetchImpl = globalThis.fetch,
    now = Date.now,
    timeoutMs = defaultTimeoutMs,
  } = options
  const realm = parseIssuer(issuer)
  if (!realm || typeof accessToken !== 'function' || typeof fetchImpl !== 'function' ||
      typeof now !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) invalid()

  async function send(input) {
    try {
      if (!input || typeof input !== 'object') return false
      const { issuer: targetIssuer, subject, expiresAt } = input
      if (targetIssuer !== issuer || typeof subject !== 'string' ||
          !subjectPattern.test(subject) || !Number.isSafeInteger(expiresAt)) return false
      const startedAt = now()
      if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || expiresAt <= startedAt) return false

      // The access token comes only from the trusted server-side closure. It is
      // bounded by the same deadline and may use the AbortSignal when provided.
      const token = await withDeadline(signal => accessToken(signal), timeoutMs)
      if (typeof token !== 'string' || !tokenPattern.test(token)) return false
      const afterToken = now()
      if (!Number.isSafeInteger(afterToken) || afterToken <= 0 || expiresAt <= afterToken) return false

      const userUrl = `${realm.userBase}/${subject}`
      const authorized = await withDeadline(async signal => {
        const response = await fetchImpl(userUrl, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
          redirect: 'manual',
          signal,
        })
        if (!response || isRedirect(response) || response.status !== 200) return false
        let user
        if (typeof response.text === 'function') {
          const text = await response.text()
          if (typeof text !== 'string' || text.length > maxResponseLength) return false
          user = JSON.parse(text)
        } else if (typeof response.json === 'function') {
          user = await response.json()
        } else {
          return false
        }
        return eligibleUser(user, subject)
      }, timeoutMs)
      if (authorized !== true) return false

      const current = now()
      if (!Number.isSafeInteger(current) || current <= 0 || expiresAt <= current) return false
      const lifespan = Math.min(maxLifespanSeconds, Math.floor((expiresAt - current) / 1000))
      if (!Number.isSafeInteger(lifespan) || lifespan < 1) return false

      const actionsUrl = `${realm.userBase}/${subject}/execute-actions-email?lifespan=${lifespan}`
      const delivered = await withDeadline(async signal => {
        const response = await fetchImpl(actionsUrl, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(['UPDATE_PASSWORD']),
          redirect: 'manual',
          signal,
        })
        if (!response || isRedirect(response)) return false
        return response.status === 204
      }, timeoutMs)
      return delivered === true
    } catch {
      return false
    }
  }

  return Object.freeze({ send })
}
