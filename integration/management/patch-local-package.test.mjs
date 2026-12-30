import { test } from 'node:test'
import { proveLocalPackagePatch } from './tests/patch-local-package.mjs'

test('private Debian package readback and scoped patch retry', {
  skip: process.env.RETE_RUN_LOCAL_PACKAGE_FIXTURE !== '1' && 'Debian package fixture requires explicit opt-in',
}, proveLocalPackagePatch)
