# PRD-753 scoped devices

`createScopedDeviceEndpoint({ orgConsole })` is an opt-in, in-process adapter for
the existing organization member-review panel. Pass the encrypted request from
the current signed browser login and an already parsed JSON command. Supported
commands are `{ "action": "list", "query": "" }`,
`{ "action": "detail", "id": "alpha" }`, and `{ "action": "export" }`.
The export command is reserved for explicit preview. The adapter has no
production HTTP route.

The endpoint opens a session and reads its member-review binding before and
after each successful device operation. The actor's own review row must have
`device.read`. Its `export` permission sets `canExport` and gates preview
before `exportRows` is called. The review must have a directory timestamp no
more than five minutes behind its check time. The legacy registry access
continues to enforce device scope and current installation generation.

Success returns `organizationId`, `principalId`, `scopeRevision`, `checkedAt`,
`directorySyncedAt`, `canExport`, and `rows`. The revision comes from the review
for the same login. Rows have only `id`, `name`, `siteId`, and `groupId`, with
a maximum of 200 rows and exactly one for successful detail. Search matches
case-insensitive substrings of the ID or name after trimming the query. Errors
carry only `error` and use status 400, 401, 403, 404, or 409.

## Synthetic verification

From repository root with the declared Node version and existing dependencies:

```sh
node --test integration/management/organization-devices.test.mjs
```

Browser fixtures can import `deviceFixture(t)` with an `after(fn)` cleanup
registrar. The fixture returns `request(command)` and `revoke()`. Alternatively
launch `node integration/management/organization/scoped-devices/fixture.mjs`
and send one JSON command per stdin line. Each stdout line is the corresponding
response. The exact control line `{"op":"revoke"}` returns `{"status":204}`.
Close stdin to finish and clean up. The initial list provides the revision for
the browser session. The two visible devices share the name `Shared device`,
site `s1`, and group `group-1`. Their IDs are `alpha` and `beta`.

The signed OIDC issuer reuses the repository's synthetic key and certificate
fixture via in-process Fetch. SQLite storage is temporary. The fixture
translates the registry's derived group IDs into the browser fixture's fixed
group IDs after reading each device from the real registry.

## Private HTTPS browser fixture

From the repository root, launch the server through a local harness with
private stdin and stdout pipes. Replace `ABS_ASSET_DIR` with the absolute path
to an owner-only directory (mode `0700`) containing `index.html`,
`fixture.js`, and `fixture.css` as regular owner-only files (mode `0600`).

```sh
node integration/management/organization/teams/https-server.mjs ABS_ASSET_DIR
node integration/management/organization/teams/https-server.mjs ABS_ASSET_DIR --scoped-devices
```

The first command serves the teams fixture. For the second, bundle
`client/tests/browser/scoped-devices/https-page.js` as `fixture.js` and load
it from the fixture HTML. Both modes listen on an ephemeral loopback port and
send one JSON line containing `origin`, `pin`, `bootstrap`, and `now` over
the private stdout pipe. Supply the bootstrap value once in the
`X-Rete-Bootstrap` header on `GET /`. The server issues a signed-session
cookie with `Secure`, `HttpOnly`, `SameSite=Strict`, and `Path=/`.
Keep bootstrap and cookie values out of logs, URLs, and browser scripts.

Device mode accepts same-origin `POST /synthetic/organization/devices` with
exact `Content-Type: application/json`, `X-Rete-Device-Action: review`,
and one of the JSON commands above. The response uses the endpoint's HTTP
status and JSON body directly. Hidden and missing IDs produce the same 404
response. Export previews stay in the page.

Send `revoke` followed by a newline on stdin to revoke directory access and
receive `{"status":204}` on the control pipe. Close stdin to stop the server
and clean up its temporary state.
