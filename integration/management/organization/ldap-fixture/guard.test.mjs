import assert from 'node:assert/strict'
import test from 'node:test'
import { assertLdapLab } from './guard.mjs'
import { createLdapProvider } from './provider.mjs'

test('LDAP lab guard refuses the default non-guest environment', {
  skip: process.platform === 'linux' && process.env.RETE_LDAP_LAB === 'local-only',
}, () => {
  assert.throws(assertLdapLab, { message: 'LDAP fixture requires an isolated guest' })
})

test('LDAP read propagates a pre-abort before the guard or clock', async () => {
  const reason = new Error('fixture read cancelled')
  const provider = createLdapProvider({
    organizationId: 'fixture-org',
    issuer: 'fixture-ldap',
    clock: () => assert.fail('pre-aborted read reached the clock'),
    caFile: '/tmp/rete-ldap-Ab1234/cert.pem',
  })
  await assert.rejects(provider.read(AbortSignal.abort(reason)), error => error === reason)
})
