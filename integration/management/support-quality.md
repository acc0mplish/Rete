# Synthetic support session quality

`createSupportAssignment` accepts a trusted `readQuality(assignmentId)` source. The source may return a sample or a promise. The assigned operator calls `await readSessionQuality(principal, assignmentId)` after both parties acknowledge the current assignment.

The server checks the current claim, actor, site scope, session binding, stop state, and grant before and after reading the source. The source runs outside the SQLite transaction. Samples are projected into four fields and held only for the current request. Revoking or stopping the assignment blocks further reads and discards responses still in flight.

| Field | Accepted value |
| --- | --- |
| `observedAt` | Nonnegative safe integer UTC milliseconds, at most 15 seconds old and never in the future |
| `rttMs` | Integer from 0 through 60000 |
| `lossPermille` | Integer from 0 through 1000 |
| `codec` | `av1`, `h265`, `h264`, `av1High`, or `riv` |

An absent, malformed, or failing source yields `503 quality-unavailable`. Samples outside the time window yield `409 quality-outside-window`. Authorization and lifecycle checks use the existing synthetic support errors.
