# Web console WebSocket Origin policy (PRD-455)

The HTTP/1.1 upgrade at `/ws` requires one `Host` and one browser `Origin`.
Over TLS, the Origin must have the form `https://host[:port]`. Plain HTTP
upgrades are allowed for development when the TCP peer is loopback, the Host
names `localhost` or a loopback IP literal, and the Origin has the form
`http://host[:port]`.

The Host and Origin must agree on host and effective port. DNS names compare
case-insensitively, IPv6 literals are bracketed and compare by address, and
omitted ports mean 443 for HTTPS or 80 for HTTP. A non-default browser-facing
port must be preserved. Origin values with paths, credentials, query strings,
fragments, or multiple origins are rejected. Clients that omit Origin must
supply it to upgrade. Page GETs and the existing authentication middleware keep
their behavior. Configured private-origin deployments still apply their
earlier, stricter exact HTTPS checks before the upgrade handler.

## Reverse proxy configuration

For HTTPS public endpoints, use TLS passthrough, or terminate client TLS and
open a separate, verified TLS connection to the Rete backend. In the latter
configuration:

- Forward HTTP/1.1 WebSocket upgrades to the backend's `/ws`, including
  `Connection: Upgrade` and `Upgrade: websocket`. Strip any public sub-path
  prefix when mapping to the backend route.
- Preserve the original browser-facing `Host`, including any non-default port,
  and forward the browser's `Origin` unchanged. Keep one of each.
- Configure backend certificate verification and the backend TLS server name
  independently of the upstream HTTP Host.
- In private-origin mode, preserve the exact configured Host and Origin.

Rete uses its own connection's TLS state and, for HTTP development, its actual
TCP peer address. `Forwarded`, `X-Forwarded-Host`, and `X-Forwarded-Proto` have
no role in this decision. The older HTTP-upstream and forwarded-Host fallback
described in [the deployment guide](../docs/deploy.md) cannot carry HTTPS
browser upgrades under PRD-455. An HTTP upstream still carries eligible
loopback HTTP development upgrades. Proxies must never rewrite Origin to make
an unrelated browser site appear same-origin.

## Local fixtures

With an existing `rete-web` binary, run
`python3 web/tests/websocket_origin.py /path/to/rete-web` for the personal
TLS and loopback HTTP cases. It uses a temporary page, synthetic credentials,
and loopback sockets. The existing `web/tests/private_origin.py` fixture
covers the configured HTTPS private-origin gate.
