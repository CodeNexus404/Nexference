# Nexference Workspace Portability — Release Notes

These notes describe the Workspace Portability feature present at repository version `2.4.0`, as declared in `package.json`.

This is release-preparation documentation only. No production release, Git tag, package version change, or release publication has been performed.

## Overview

Workspace Portability adds versioned, human-readable JSON workflows for moving selected Nexference workspace data between browsers and machines. It covers single profiles, profile bundles, and full workspace backups containing custom providers, adopted providers, safe gateway settings, and configuration profiles.

The feature is designed for manual transfer: a user exports a JSON file, stores it securely, and imports it on the target workspace after reviewing a read-only preview. Credentials are not exported or restored by these workflows.

## Major capabilities

### Profile portability

- Export one profile as a strict single-document JSON file.
- Export all profiles as a versioned bundle.
- Import a single profile, a versioned bundle, or a legacy raw profile object.
- Preview profile imports before any write.
- Choose between preserving existing IDs and regenerating all imported profile IDs.

### Workspace backup

- Export a versioned workspace backup JSON file.
- Include custom provider records, adopted provider records, their safe model metadata, allowlisted gateway settings, and configuration profiles.
- Include a summary with record and exclusion counts.
- Exclude credentials, proxy tokens, environment secrets, raw Claude settings, absolute paths, runtime state, and execution history.

### Workspace import

- Parse and strictly validate a workspace backup before write.
- Detect provider, gateway, and profile conflicts.
- Preview planned changes in Skip mode or Copy mode before confirmation.
- Import providers through the server endpoint first, then restore allowlisted gateway settings and save profiles.
- Use the provider IDs actually returned by the backend when restoring dependent references.
- Show a final per-category outcome summary.

### Recovery and rollback

- Maintain a durable browser-local recovery journal for interrupted imports.
- Detect interrupted transactions after reload without automatically applying destructive changes.
- Inspect recovery evidence read-only before choosing an action.
- Retry recovery for an active transaction; when no destructive action is needed, retry only re-inspects.
- Explicitly confirm browser-local rollback before restoring recorded snapshots.
- Use Web Locks, when available, to serialize destructive recovery across tabs.
- Fail closed when Web Locks are unavailable, busy, or throwing.

## Supported formats

### Profile files

| Format | Identifier | Version support |
|---|---|---|
| Single profile | `nexference-profile` | `1` only |
| Profile bundle | `nexference-profile-bundle` | `1` and `2`; exports use `2` |
| Legacy raw profile | no wrapper | accepted when it passes strict profile validation |

### Workspace backup

| Field | Value |
|---|---|
| Format identifier | `nexference-workspace-backup` |
| Schema version | `1` |
| Categories | `customProviders`, `adoptedProviders`, `gateway`, `profiles` |
| Download name | `nexference-workspace-backup-YYYY-MM-DD.json` |

Workspace backups do not provide forward compatibility. A backup from a newer schema version is rejected rather than partially interpreted.

## Import modes

| Behavior | Skip Existing | Import as New Copy |
|---|---|---|
| Existing IDs | Preserved | New IDs generated |
| Conflicting providers | Skipped | Imported as copies |
| Existing records overwritten | No | No |
| References | Existing and imported IDs are used as recorded | Dependent references are remapped to generated IDs |

Profiles restored through workspace import are saved only. They are not automatically applied.

## Provider restoration

Provider records are imported through `POST /api/provider-import`. The server revalidates the request and backup, reconstructs supported record fields, writes custom and adopted provider stores, verifies persisted values, and attempts reverse-order compensation if a write or verification fails.

The two backend provider stores are separate files and are not atomically updated together. A partial provider import is reported with per-category outcomes and may require manual backend recovery.

## Gateway and profile restoration

Gateway restoration writes only allowlisted settings and verifies persisted values. Existing provider gateway settings and the custom format setting are preserved when applicable. Credential-shaped gateway keys are never imported.

Profile restoration saves valid profiles and skips profiles whose provider references cannot be resolved. Each save is verified. Profiles are never automatically applied during import.

## Security protections

- Strict allowlists and type checks at every supported nesting level.
- Rejection of secret-shaped fields, unsafe URLs, absolute filesystem paths, prototype-pollution keys, and credential-bearing URLs or tokens.
- Size, depth, and record-count limits before and during parsing.
- No export or import of API keys, proxy tokens, environment secrets, raw Claude settings, runtime state, or execution history.
- Sanitized backend error codes and responses.
- Read-only recovery inspection, explicit confirmation for browser-local rollback, and explicit confirmation for backend removal.
- Browser-local rollback restores only recorded snapshots and does not delete backend provider records.
- Imports record a transaction marker on created provider records; explicit removal deletes only records that still carry that marker.
- Invalid recovery journals are preserved under a quarantine key instead of blocking all future imports.

## Known limitations

- Workspace import is explicitly non-atomic across provider stores, browser gateway settings, and browser profiles.
- Backend provider records are not automatically deleted by rollback. Explicit removal is only available for imports that recorded a transaction marker and ID mappings; older imported records remain manual-recovery evidence only.
- Profile imports and workspace profile restoration do not apply profiles automatically.
- Backup schema `1` has no forward compatibility with newer schemas.
- A workspace file up to 10 MiB can pass browser preview and then fail the server-side provider-import request limit of 5 MiB with `PAYLOAD_TOO_LARGE`.
- Export and import gateway-settings counts can differ because export counts the custom format setting and import planning counts provider entries.
- The final workspace summary provider count can include model counts in addition to provider counts.
- A successful no-op provider import can be displayed with an `imported` category status.
- Some provider verification details are reduced to generic `VERIFICATION_FAILED` messages.
- Missing model references can produce warnings for providers that exist only in the current workspace because those provider models are not always available to the planner.
- Recovery UI displays raw stable codes for lock-unavailable, lock-busy, and similar conditions rather than a longer plain-language explanation.
- Corrupted or unsupported recovery records are preserved under a quarantine key without destructive action; there is no UI path for acting on the quarantined evidence. A valid journal remains usable for new imports and for its valid records.
- Recovery tokens are journal-consistency guards, not cryptographic authentication secrets.

## Testing summary

### Automated regression

The following suites were rerun during Phase 8 preparation from the verified baseline:

- Phase 1–5 regression: **195/195** checks passed.
- Phase 6 regression: **58/58** checks passed.
- Phase 7 service integration: **26/26** checks passed.
- Phase 7 browser E2E: **10/10** scenarios passed.
- Combined total: **289/289** checks passed.

Additional verification:

- `git diff --check`: PASS.
- Credential/secret scan: PASS.
- `node --check` on all changed JavaScript files: PASS.
- Protected Claude configuration component hashes: PASS.
- Full source baseline hashes: PASS.

Automated results are evidence of regression coverage only. They do not replace manual user acceptance testing.

### Manual user acceptance testing

The manual UAT checklist is prepared in `docs/WORKSPACE-PORTABILITY-UAT.md`. All manual scenarios are currently `NOT RUN`. No manual UAT result has been claimed or recorded as passed.

## Release status

No package version was changed. The repository remains at version `2.4.0`. No Git tag was created and no release was published.
