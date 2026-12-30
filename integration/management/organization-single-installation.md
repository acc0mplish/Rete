# Single-organization management fixtures

A local installation binds one organization to one SQLite registry. Keep the
organization ID stable when reloading the same registry. Site IDs, member IDs
and device IDs identify rows inside that organization.

## Loading settings

Use `readConfig(path)` for an on-disk fixture. The existing private file,
ownership and 1 MiB limits apply. Save the document as UTF-8 without a byte
order mark. Each JSON object must have unique keys, including keys that use
different escape sequences for the same characters. Separate objects can
reuse the same key.

The root `organization` supplies the ID and label. A separate
`organizations` collection is rejected. Any explicit `organizationId` on
the root, organization, site, member or device must equal the installation's
ID. A nested organization reference must identify that same organization.
Existing rows without an explicit ID inherit the installation. The following
excerpt assigns a single site to the configured organization.

```json
{
  "organization": { "id": "example", "label": "시험 조직" },
  "sites": [
    { "id": "s1", "label": "서울", "organizationId": "example" }
  ]
}
```

## Registry behavior

`validateConfig` and `createRegistry` check the original ownership fields
before projecting rows into maps. A conflicting input is rejected before the
registry opens. Existing direct registry fixtures may continue to supply an
ID without a label. The configuration file still requires a label.

The existing database binding is checked again during startup. A valid input
for another organization cannot replace the existing binding. Restore the
correct fixture and reopen the original database after rejection. Preserve
the database and its certificate history. Do not delete the organization row
or reset the database to work around a mismatch.

## Local verification

Run from the repository root with the locked management dependencies installed.

```sh
node --test integration/management/organization-config-import.test.mjs \
  integration/management/organization-registry-import.test.mjs \
  integration/management/organization-signed-scope.test.mjs
```

These tests use temporary settings, synthetic identities and local storage.
They do not grant access, change a live provider or run commands on devices.
See also [directory persistence](organization-directory-storage.md),
[scheduled reviews](organization-job-session.md) and
[the signed console](organization/workspace/organization-workspace.md).
