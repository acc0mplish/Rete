# Loro third-party notice

`rete-link` optionally uses Loro 1.21.2 under the MIT License. Loro is
maintained by the Loro contributors. Retain the upstream copyright and
permission notice from the published package when redistributing it.

- [Loro 1.21.2 package](https://crates.io/crates/loro/1.21.2)
- [Loro upstream license](https://github.com/loro-dev/loro/blob/main/LICENSE)

Both the collaboration module and Loro are excluded unless the
`session-collab` feature is enabled. Loro's default features are disabled.

## Local trust and schema

The trusted host is the sole writer. The trusted web backend holds a replica.
The current room gate checks local enablement, organization policy, entitlement,
and peer support. Cargo feature inclusion is the build gate. Trusted ingress
supplies current verdicts, the authenticated member's generation, permissions,
and monotonic time. Room IDs must be unique across room lifetimes.

| Loro root | Schema |
| --- | --- |
| `presence` | Map from member ID to self-reported readiness. Readiness alone says nothing about connection liveness. |
| `control_requests` | Movable list of member IDs. Members can append or cancel their own request. Host can reorder or remove requests. |
| `proposals` | Map from member, generation, and sequence to proposal text. |
| `annotations` | Map from member, generation, and sequence to normalized x, y, and text. |
| `chat` | Map from member, generation, and sequence to message text. |

Text roots use `member:generation:sequence` keys assigned by the host.
Retiring a membership invalidates ingress. Reconnect issues a new generation
and retains the same member's rate window to prevent resets by reconnecting.
The local prototype caps the room at 64 member IDs and 512 document writes.
A queue entry is a coordination request. Input authority lives outside this
document.

Trusted in-process peers use the existing length-prefixed `rete-link::wire`
seam. Each frame carries a schema version, a room ID, and opaque Loro updates,
with a 1 MiB payload cap including the header. The backend uses its applied
checkpoint for reconnect. Keep checkpoints, views, and frames within trusted
code. Production networking, participant projections, and control grants
remain out of scope.
