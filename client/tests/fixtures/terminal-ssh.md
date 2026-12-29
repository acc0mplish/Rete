# Local SSH terminal acceptance

From the repository root, use the coordinator's isolated dependency directory
containing Paramiko 5.1.0 and its dependencies. Python 3.11 or later and the
client's Node version are required.

```sh
RETE_TERMINAL_SSH_PYTHONPATH=/absolute/path/to/coordinator-dependencies \
  node --test client/tests/terminal-ssh.test.ts
```

Require eight passing cases and zero skips. Without the opt-in path this suite
reports skips. A supplied path with a missing or incorrect Paramiko fails.
The test process passes the directory as Python's `PYTHONPATH`, disables site
loading and bytecode writes, and checks the imported package path and version.

Each case uses two authenticated Paramiko transports over a local socket
pair, an in-memory host key pinned before authentication, and a separate
in-memory client key. The server admits one session channel. The fixture
probes rejected authentication, channel opens, global requests, remote port
forwarding, and shell or exec. Each scenario uses a fresh socket pair.

The frame sender's stdout crosses SSH to the frame receiver's stdin. The
viewer checks the accepted generation and renders the known synthetic scene.
Its in-memory graphics output must equal the current frame's wire payload.
The approved pointer maps to source coordinates (24, 12) and travels back
over the same SSH channel. Policy loss, permanent revoke, stale-only frames,
and a wire abort must yield an empty reverse stream. No TCP listener,
terminal emulator, host SSH configuration, or user credentials are involved.
