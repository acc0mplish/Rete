import { readFileSync } from 'node:fs'
import test from 'node:test'
import { verifyAndroidLifecycleReports } from './tests/android-lifecycle-report.mjs'

const fixture = process.env.RETE_ANDROID_LIFECYCLE_FIXTURE

test('Android HostState lifecycle reports round-trip through the mobile registry', {
  skip: fixture === undefined && 'Generate JSONL and set RETE_ANDROID_LIFECYCLE_FIXTURE'
}, () => {
  verifyAndroidLifecycleReports(readFileSync(fixture, 'utf8'))
})
