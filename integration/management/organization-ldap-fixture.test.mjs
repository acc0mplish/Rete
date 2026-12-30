import test from 'node:test'
import './organization/ldap-fixture/guard.test.mjs'
import { runLdapFixture } from './organization/ldap-fixture/live.mjs'

test('isolated LDAPS refresh persists only current provisioned permissions', {
  skip: process.env.RETE_LDAP_LAB !== 'local-only',
  timeout: 120_000,
}, runLdapFixture)
