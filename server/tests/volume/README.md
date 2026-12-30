# Synthetic database volume fixture

PRD-739 and PRD-740 share this host and guest contract. Run from the repository
root with unoptimized host Python 3.9 or later. The runner reads only the
Docker endpoint from the active context, or uses explicit `DOCKER_HOST` when
`DOCKER_CONTEXT` is unset or empty. The endpoint must be an unambiguous
`unix:///absolute/path` to a socket owned by the current effective user or
root. Invalid endpoints and socket symlinks fail before daemon use. All
daemon commands pin that endpoint with a sanitized environment. Provide an
approved local Linux image ID
with guest Python 3.12 at `/usr/bin/python3`, an empty mode-1777 `/var/tmp`,
and no image-declared volumes. Provide the separately implemented
`server/tests/volume/fixture.py` and approved absolute Linux server executable
path with its independently approved SHA-256. Bind source paths must exclude
commas, double quotes, line breaks, and NUL. Keep both bind sources and their
parent paths stable for the duration. The Docker daemon must be able to read
both mounts, and guest UID 1000 must be able to execute the server.

```sh
python3 -B server/tests/volume/run.py \
  --image "${LOCAL_IMAGE_ID}" \
  --binary "${APPROVED_SERVER_PATH}" \
  --sha256 "${APPROVED_SERVER_SHA256}"
```

The runner expects `PASS seed`, `PASS migrate`, `PASS reopen`, `PASS restore`,
and `PASS verify`, each on its own line in that order, followed by process exit
zero. A failed phase stops progression and emits a fixed `FAIL <phase>`
category on stderr. A failed invocation emits `FAIL volume fixture`,
including when cleanup fails. Docker and guest diagnostics stay private.

Each phase runs in a fresh isolated UID/GID 1000 container using
`/usr/bin/python3 -B /mnt/fixture.py PHASE TOKEN SHA256`. The guest requires
Python 3.12 without optimization, creates or uses only
`/var/tmp/rete-test-<TOKEN>` for synthetic state, and invokes the server only
with `--migrate-db`. It emits exactly one `PASS <phase>` line on success and
exits nonzero on failure without exposing diagnostics or keys. The token is a
fresh 32-character lowercase hexadecimal ownership marker.

The runner creates a uniquely labeled guardian from the same image ID and
never starts it. Docker assigns an anonymous local volume with `--volume
/var/tmp`. Each phase borrows it with `--volumes-from <full-guardian-id>`.
Before each start the runner checks both created containers by full ID,
name, label and image, the exact writable mount with its 64-hex volume
name, and both read-only phase binds. Extra mounts fail validation.

Each phase is removed by verified full ID even after an attach failure.
The runner rechecks the guardian and requests `docker container rm --volumes`
by full guardian ID. Docker manages anonymous volume lifetime. The runner
never deletes a volume by name. A lost create response triggers discovery
by exact random container name and label followed by full-ID verification.
Commands are bounded. Failed verification leaves uncertain resources alone.
Daemon loss, delayed creation, forced termination, cleanup errors or other
volume users can leave resources behind. Use a trusted, private local daemon.
These checks cannot protect against a privileged Docker client or daemon.

This fixture covers synthetic local behavior only. Production migration,
release signing, deployment, and real-data recovery require separate evidence.
