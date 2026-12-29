# Synthetic mobile role projection

PRD-534 backend entry point is `createMobileReportRegistry({ lookupCurrent, clock })`
in `registry/mobile-report.mjs`. Instantiate once per synthetic registry. The
clock supplies integer UTC milliseconds at server receipt and read time.

- `ingest(actor, report)` returns a boolean acceptance result.
- `read(actor, target)` returns the frozen DTO below or `null` for no DTO.
- `allowsInput(actor, target)` evaluates a synthetic input request. It requires
  current read access, a separate trusted `canInput` grant and fresh Android
  share readiness with accessibility enabled. All iOS input requests fail.
  This function changes no session permissions or entitlements.

## Trusted binding

`target` has exactly `organizationId`, `siteId`, `deviceId` and `generation`.
Pass an authenticated server-side actor context. The synchronous trusted
`lookupCurrent(actor, { organizationId, siteId, deviceId })` returns the current
server record for that scope or `null`. Its fields include the four target
fields plus `platform`, `role`, `observationEpoch`, `shareGeneration`,
`deviceActive`, `observationAllowed`, `canRead`, `canReport` and `canInput`.
Lookup supplies enrollment and share generations independently of report
assertions. A missing current share generation invalidates share observations.

`canRead`, `canReport` and `canInput` are actor-specific. Device activity and
observation approval apply to the binding. Use `null` or deny the actor-specific
flag for an actor lacking access. Return an inactive or denied binding for an
observable device stop or observation revocation. Advance the observation epoch
before accepting reports after a stop, revocation or report authority change,
including changes that occur between calls. Enrollment generations increase on
re-registration. Within an enrollment, share generations increase on restart
and observation epochs increase on renewed approval. Use a fresh enrollment or
observation epoch on binding changes that invalidate prior observations.

## Report whitelist

Reports are plain records with the target fields, `observationEpoch`, `sequence`,
`platform` and `role`. Identifiers use ASCII letters or digits followed by
letters, digits or `._:-`, up to 128 characters. Generations, epochs and
sequences are positive safe integers. Sequence increases across reports within
an observation epoch, including share turnover. Controller reports have only
the common fields. Share reports also require:

- Android: `shareGeneration`, `phase` (`requesting`, `approved`, `sharing`,
  `stopped`, `unknown`), boolean `resumed` and `accessibility` (`enabled`,
  `disabled`, `unknown`). A `sharing` snapshot represents consent followed by
  actual capture. Input readiness also needs a resumed, fresh accessibility check.
- iOS: `shareGeneration` and `phase` (`starting`, `running`, `paused`, `stopped`,
  `unknown`). Paused broadcasts retain last receipt with a delayed label.
  Share input is always `view-only`.

Duplicate and earlier sequences cannot refresh last seen. A stopped share
cannot restart on the same share generation, including across observation
regrant. The in-memory registry retains replay fences for up to 1,024 scoped
device bindings and declines new bindings at capacity. Restart discards
synthetic state and replay fences. Rotate the trusted observation epoch before
accepting new reports if reusing identities after restart.

## UI contract

```ts
{
  deviceId: string
  generation: number
  platform: 'android' | 'ios'
  role: 'controller' | 'share'
  display: 'active' | 'stopped' | 'stale' | 'unknown' | 'not-applicable'
  input: 'enabled' | 'disabled' | 'view-only' | 'unknown' | 'not-applicable'
  lastSeenAt: number | null
  delayed: boolean
}
```

Every property is scalar and frozen. Receipts supply `lastSeenAt` for every
accepted projection. Android and controller snapshots expire at 10 seconds,
and iOS share snapshots at 6 seconds. Delayed and stale states carry the last
receipt time and describe observation freshness. A reported stop stays stopped
while its share generation is current. Android `input` describes observed
readiness. The trusted input grant is evaluated separately per request.

Render only an accepted controller role or share in the current authorized
scope. Match both `deviceId` and `generation` and clear on denial or scope change.
No transport, native report collection or production entitlement wiring is
included.

Run synthetic tests from the repository root:

```sh
node --test integration/management/mobile-report.test.mjs integration/management/mobile-role.test.mjs
```
