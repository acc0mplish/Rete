import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { createAuthenticatedOrganizationConsole } from './oidc-console.mjs'
import { cookiePair, fixture, incoming } from './oidc-fixture.mjs'

const denied = error => [401, 403].includes(error?.status)

function checkReview(review, options) {
  assert.match(review.scopeRevision, /^[a-f0-9]{32}$/)
  assert.deepEqual(review, {
    organizationId: options.config.organization.id,
    principalId: 'admin',
    scopeRevision: review.scopeRevision,
    checkedAt: options.clock(),
    directorySyncedAt: options.clock(),
    rows: [
      { id: 'admin', label: 'admin', role: 'admin', siteCount: 1, groupCount: 1,
        permissions: ['member.read', 'device.read'] },
      { id: 'viewer', label: 'viewer', role: 'viewer', siteCount: 1, groupCount: 1,
        permissions: ['device.read'] },
    ],
  })
}

async function produceSample(t) {
  const { options, login, subject, revokeDirectory, restoreDirectory } = await fixture(t)
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)

  async function signedReviewRequest() {
    const response = await login(handle, subject, ['pwd', 'mfa'])
    assert.equal(response.tokenIssued, true)
    assert.equal(response.status, 302)
    assert.equal(response.headers.location, '/')
    const cookie = cookiePair(response.headers['set-cookie'], '__Host-rete-session')
    return incoming('GET', '/synthetic-organization-review', { cookie })
  }

  const originalRequest = await signedReviewRequest()
  const oldSession = await orgConsole.open(originalRequest)
  const uncheckedSession = await orgConsole.open(originalRequest)
  const review = await orgConsole.review(oldSession)
  checkReview(review, options)

  revokeDirectory()
  await assert.rejects(orgConsole.review(oldSession), denied)
  await assert.rejects(orgConsole.open(originalRequest), denied)

  restoreDirectory()
  const freshSession = await orgConsole.open(await signedReviewRequest())
  const replacement = await orgConsole.review(freshSession)
  checkReview(replacement, options)
  assert.notEqual(replacement.scopeRevision, review.scopeRevision)
  await assert.rejects(orgConsole.review(oldSession), denied)
  await assert.rejects(orgConsole.review(uncheckedSession), denied)

  return { review, replacement, revoked: true }
}

async function main() {
  assert.equal(process.argv.length, 2)
  const cleanups = []
  let sample
  try {
    sample = await produceSample({ after: cleanup => cleanups.push(cleanup) })
  } finally {
    let cleanupFailed = false
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup()
      } catch {
        cleanupFailed = true
      }
    }
    assert.equal(cleanupFailed, false)
  }
  process.stdout.write(JSON.stringify(sample) + '\n')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch {
    process.stderr.write('Synthetic access review sample failed.\n')
    process.exitCode = 1
  }
}
