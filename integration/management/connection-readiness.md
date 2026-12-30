# Restricted-network connection evidence

`connectionReadiness` in `client/src/lib/relay-diagnostics.ts` projects
independent web-login, relay UDP, relay address, and direct-session evidence
to fixed codes. Pass observations from the same connection attempt or current
session. An absent observation is `unknown`. A successful login only supplies
web-login evidence. Pass direct-session results only when the direct route was
observed. The exact native transport rejection supplies address evidence and
leaves relay UDP unknown. A valid bare address using port 443 does not imply TCP.

Relay trust, version, and authentication are separate outcomes. Use an
explicit relay authentication result from the relay observer. The private-only
policy is reported as selected. The projection performs no connection,
route selection, authentication change, or retry. Output contains fixed codes
without raw problem details, host addresses, or identifiers.

For TCP-only diagnostics, pass the optional `compatibility` observation to
`connectionReadiness` or `RelayDiagnostics`. Supply the request, device and
server support, private-only policy state, route scope, version, trust, and
authentication from current evidence for the same relay. An explicitly absent
request returns `not-requested` and adds no compatibility guidance. Missing
evidence yields `unknown` unless there is an explicit denial. Public routes,
unsupported endpoints, incompatible versions, expired or failed trust, and
authentication failures yield `denied` with fixed reason codes. Current relay
version, trust, and authentication failures can supply negative evidence.
Complete positive evidence yields `review-required`. TCP-only remains
disabled pending specification review.

The existing relay path uses UDP/QUIC on port 7383 by default. Management
HTTPS and direct-session observations are independent of that path and give
no evidence about TCP-only support. Callers that omit the optional observation
retain the existing readiness shape and diagnostic rendering.

`measureConnectionReadiness` provides two opt-in synthetic cases. Both use
the same fixed UDP exchange on IPv4 loopback with fresh client sockets for
initial connection and reconnect. The second case drops the relay-labelled
reconnect replies. Direct and relay-labelled exchanges use the same carrier
and payload. They model the fixture conditions only. Web login and address
support stay unknown.

Each attempt has a 500 ms deadline. `connectMs` covers socket setup through
the first echo. `roundTripMs` is mean elapsed time per remaining sequential
echo. `bytesPerSecond` counts only returned payload after the first echo.
Failure stages identify fixture bind, connect, first response, transfer, or
fixture socket failure. Failed attempts have null metrics. The fixture takes
only a fixed scenario name and exports aggregate measurements.

Run `node --test integration/management/connection-readiness.test.mjs` from
the repository root to verify the loopback fixture. Run client relay tests
through the existing client test setup to verify problem mapping and
localized transport guidance.
