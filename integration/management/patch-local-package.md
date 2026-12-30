# Private Debian package patch fixture

Run in a prepared Debian Docker image with Node 26, dpkg, dpkg-deb and
dpkg-query. The coordinator must disable networking with `--network=none`
and run as a nonroot user. The fixture checks the opt-in flag, Linux,
`/.dockerenv`, nonroot UIDs and a loopback-only interface list before
creating files or invoking package tools.

From the repository root inside that container:

```sh
RETE_RUN_LOCAL_PACKAGE_FIXTURE=1 node --test integration/management/patch-local-package.test.mjs
```

The test is skipped in default CI:

```sh
node --test integration/management/patch-local-package.test.mjs
```

The fixture builds two versions of one fixed package in a private temporary
directory. Each simulated device gets its own installation root, dpkg
database and log. Each package contains one text marker and package control
metadata. Package commands use fixed executables and fixture-owned paths.
Triggers are disabled. The test checks installed status and version from
the same private database with dpkg-query and compares the installed bytes
with the expected marker before publishing software evidence.

The test records a failed dpkg invocation and reopens the attempt journal.
It verifies scope isolation, newer evidence, and renewed approval before
retrying. It also verifies that successful installation with interrupted
report delivery stays unknown until a retry publishes fresh readback.
An active session keeps reboot deferred. Historical status persists while
the displayed activity reflects the current record.
