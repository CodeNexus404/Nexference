# Nexference Workspace Portability User Guide

This guide explains how to move Nexference workspace data using JSON files. It covers profile files, full workspace backups, import modes, and recovery after an interrupted import.

This documentation describes the implementation at version `2.4.0`. It does not describe a published release or a version upgrade.

## A. Introduction

Workspace Portability lets you export selected workspace data to a JSON file and import it into another Nexference workspace. You can use it to:

- Move configuration profiles between browsers or machines.
- Back up custom and adopted providers with their safe model lists.
- Transfer allowlisted gateway settings such as base URLs, selected models, and paid-model flags.
- Reconstruct provider and profile references on the target workspace.

### What can be transferred

| Data | Profile export | Workspace backup |
|---|---:|---:|
| Configuration profiles | Yes | Yes |
| Custom provider metadata and safe model lists | No | Yes |
| Adopted provider metadata and safe model lists | No | Yes |
| Allowlisted gateway settings | No | Yes |
| Provider-card logo setting | No | Yes |
| Provider and model references inside profiles | Yes | Yes |

### What is intentionally excluded

Workspace portability does not transfer:

- API keys or `gw_key_*` values.
- Proxy tokens or proxy authentication values.
- Environment secrets.
- Raw Claude settings or Claude backups.
- Cookies and browser credentials.
- Absolute filesystem paths.
- Runtime state and execution history.
- Arbitrary `data:` payloads. Only an allowlisted image data URL inside a provider's `logo.url` is portable.
- Provider data that fails strict validation or contains secret-shaped fields.

Credentials are not restored by workspace import. After importing, configure credentials separately in the target environment.

### Where the controls are

- Go to **Settings → Configuration Profiles** for **Import Profile** and **Export Profiles**.
- Go to **Settings → Workspace Backup** for **Import Workspace**, **Export Workspace**, and **Review Recovery**.

Profiles are also available from **Configuration → Profiles**.

## B. Exporting a workspace

1. Open Nexference.
2. Go to **Settings → Workspace Backup**.
3. Select **Export Workspace**.
4. Review the **Export workspace** preview. The subtitle identifies the workspace backup format and schema version.
5. Review the counts for custom providers, adopted providers, models, gateway settings, profiles, and excluded records.
6. Select **Download JSON** to save the file.

The download is named `nexference-workspace-backup-YYYY-MM-DD.json`. A second export on the same day uses the same filename, so rename it if you need to keep both copies.

The export summary explains what was included and how many records were excluded as unsupported or unsafe. Export is read-only: it does not change your providers, gateway settings, or profiles.

Provider-card logo choices are exported with the provider record using exactly one of three values: `website` (**Fetch from URL**), `file` (**Upload file**), or `initials` (**Use initials**). An uploaded image is exported only as an allowlisted base64 image data URL in `logo.url`; unsafe `data:` payloads and oversized or unsupported image types are omitted and reported in the exclusions. Older records without an explicit logo choice are exported as `website` unless their stored source identifies an uploaded file or generated initials, so the backup remains portable.

**Keep current** is available only as an edit-screen action when you do not want to change a logo. It is not a fourth logo setting and is never exported or imported.

To store profiles separately:

1. Go to **Settings → Configuration Profiles**.
2. Select **Export Profiles** for a bundle, or **Export** on one profile row.
3. Save the JSON file.

A single profile is saved as `nexference-profile-<id>.json`. A bundle is saved as `nexference-profiles.json`.

## C. Importing a workspace

1. Go to **Settings → Workspace Backup**.
2. Select **Import Workspace** and choose a workspace backup JSON file.
3. Nexference parses and validates the file before making changes.
4. Review the **Import workspace** preview:
   - Counts show custom providers, adopted providers, gateway settings, profiles, and skipped duplicates.
   - Warnings explain unresolved references or unsupported records.
5. Choose an import mode:
   - **Skip mode — preserve existing IDs and settings (recommended)**
   - **Copy mode — regenerate IDs and remap references**
6. Select **Confirm import**, or **Cancel** to make no changes.
7. Watch the result:
   - **Workspace import complete** means all reported categories completed successfully.
   - **Workspace import finished with issues** means one or more categories need review.
   - **Workspace import failed** means the file was rejected or the import could not proceed safely.

During confirmation, Nexference first imports providers through the secure backend endpoint. Only then does it restore gateway settings and save profiles. The final summary reports provider, gateway, and profile outcomes separately.

Imported profiles are saved only. They are not automatically applied.

The same three logo choices are restored on import: `website` (**Fetch from URL**), `file` (**Upload file**), and `initials` (**Use initials**). Import validates the choice and the safe logo URL before writing a custom or adopted provider. If an older backup has no explicit `logo.mode`, Nexference derives it from `logo.source` (`upload` → `file`; `generated` or `fallback` → `initials`) and otherwise uses `website`. The provider edit screen then opens with the restored choice selected. No API key or other credential from a backup is used to fetch a logo.

## D. Understanding import modes

| Behavior | Skip Existing | Import as New Copy |
|---|---|---|
| Existing IDs | Preserved | New IDs generated |
| Conflicting providers | Skipped | Imported as copies |
| Existing records overwritten | No | No |
| References | Existing/imported mappings | Remapped to copied IDs |

Use **Skip mode** when you want to add missing records without changing identifiers already in use. Use **Copy mode** when the same backup must be imported alongside records that already exist and you need separate copies with their own references.

In Copy mode, generated provider and profile IDs are created during preview. The backend returns the actual provider IDs it wrote, and those actual IDs are used when restoring gateway and profile references. Preview IDs are not treated as final backend IDs.

Missing provider references are reported as warnings rather than silently invented. A profile or gateway setting with an unresolved provider may be skipped during restoration.

## E. Recovery and rollback

### Why a recovery journal exists

Workspace import is not atomic. Provider records live in backend stores, while gateway settings and profiles are browser-local. If the browser closes or a step fails, Nexference needs a durable record of what was planned and which browser values were captured before writing. That record is the recovery journal, stored in browser local storage.

### What happens after an interrupted import

After reload, Nexference inspects the journal. It does not automatically roll back or delete anything. The **Workspace Backup** panel shows a warning when recovery needs inspection.

### How to inspect and retry

1. Go to **Settings → Workspace Backup**.
2. Select **Review Recovery**.
3. Review the listed transaction cards. The list is read-only.
4. Select **Inspect Details** to see safe evidence, including mapped provider IDs and the backend limitation note.
5. Select **Retry Recovery** if the record is still active. Retry may only re-inspect the transaction when no destructive action is needed.

If the journal is corrupted, unsupported, or contains an invalid record, Nexference preserves the raw journal under a quarantine key before starting a fresh journal for the next import. The invalid record is not acted on, and a stale record no longer blocks later imports.

### How to roll back browser-local changes

1. Go to **Settings → Workspace Backup → Review Recovery**.
2. Find the interrupted transaction and select **Roll Back**.
3. Read the confirmation carefully.
4. Select **Roll Back** again to confirm.

Confirmation is required because rollback restores previously recorded browser-local values and can remove newly imported gateway keys and profiles. It restores only snapshots that were recorded for that transaction. It does not restore arbitrary browser storage, credential keys, backend provider stores, or Claude Code configuration.

### Web Locks

Destructive recovery requires the Web Locks API. Nexference requests a lock with `ifAvailable: true`. If Web Locks are unavailable, the lock is busy, or the request throws, recovery fails closed and no destructive action is taken.

You may see `Recovery failed` or `Rollback incomplete` with a code such as `RECOVERY_LOCK_UNAVAILABLE` or `RECOVERY_LOCK_BUSY`. If another tab is performing recovery, wait for it to finish and try again. If the browser does not support Web Locks, use a supported browser for destructive recovery.

### Backend provider records

Rollback does not automatically delete backend provider records. Imports made from the current version write a `provenance.importTransactionId` marker onto each provider record they create, so there is now a safe way to remove exactly those records.

1. Go to **Settings → Workspace Backup → Review Recovery**.
2. Select **Remove imported workspace** on the transaction card. If mappings are missing or the records were already removed, the button is unavailable or reports an idempotent result.
3. Read the confirmation carefully. Removal is irreversible and is separate from browser-local rollback.
4. Confirm once more.

The backend receives only the provider IDs recorded for that transaction. It deletes a record only when that record still carries the same transaction marker. Missing records, records without that marker, and records owned by a different transaction are reported as skipped and are never deleted. This endpoint requires the same local-only Host/Origin protections as the rest of the API.

The recovery details retain the provider ID mappings and the recorded removal outcome (deleted, skipped, and verification status).

## F. Security and privacy

Nexference uses strict allowlists and rejects secret-shaped fields during export, import, and recovery recording.

- **API keys are excluded.** `gw_key_*` values are never read by the gateway collector.
- **Proxy tokens are excluded.** Proxy authentication values are not read or exported.
- **Environment secrets are excluded.** Environment credential fields are rejected.
- **Runtime state and execution history are excluded.**
- **Raw Claude settings are excluded.** Workspace export does not read or rewrite Claude settings files.
- **Credentials are not restored by workspace import.** Configure them again after import.
- **Errors are sanitized.** Validation messages use stable codes and short reasons rather than raw secret values.

Workspace backups are still portable JSON files. Store them securely, avoid placing them in public repositories or shared chat threads, and delete old copies you no longer need.

## G. Troubleshooting

| Problem | Likely reason | What to do |
|---|---|---|
| Invalid JSON | The file is not valid JSON or was edited after export. | Re-export from Nexference and try again. |
| Unsupported backup version | The backup came from a newer schema version. | Use a backup exported with schema `1`. This implementation cannot read newer workspace schema versions. |
| Duplicate provider IDs | The file contains duplicate IDs, or the IDs conflict with records in the target workspace. | For file-internal duplicates, re-export the source workspace. For workspace conflicts, choose Skip mode or Copy mode. |
| Missing provider references | The backup did not include a provider referenced by a gateway setting or profile. | Re-export with the provider included, or accept the warning knowing that dependent references may be skipped. |
| Import rejected by backend | The serialized provider request exceeded 5 MiB, contained unsafe fields, had invalid mappings, or the backend rejected the records. | Use a smaller backup, remove unsupported data, re-export, and review the reported error code. |
| Partial provider import | Backend custom and adopted provider stores are separate files and are not atomically updated together. | Review the per-category summary and recovery details. Backend provider records are not deleted automatically. Reconcile them manually. |
| Gateway restoration failure | A gateway write or verification failed. | Nexference restores the recorded gateway snapshot. Review the error, correct the local condition, and retry from a valid backup. |
| Profile restoration failure | A profile was malformed, had an unresolved provider, or failed verification. | Nexference preserves the snapshot of affected profile storage. Re-export valid profiles and retry. |
| Interrupted import | The browser closed or a step failed before the transaction completed. | Reload, go to **Settings → Workspace Backup → Review Recovery**, inspect evidence, then retry or roll back if offered. |
| Recovery lock busy | Another tab is already performing recovery for that transaction. | Wait for the other tab to finish, then try again. |
| Web Locks unavailable | The browser does not support Web Locks or the request failed. | No destructive recovery is performed. Use a browser with Web Locks support. |
| Manual backend provider recovery | Rollback completed only for browser-local snapshots. | Open **Inspect Details** in the recovery panel and use the retained provider ID mappings to reconcile backend records manually. |

## H. Frequently asked questions

### Does importing overwrite my existing providers?

No. Skip mode skips conflicting providers. Copy mode generates new IDs for imported copies. Existing records are not overwritten.

### Are API keys included?

No. API keys, proxy tokens, environment secrets, and other credential-shaped values are excluded.

### Can I migrate to another computer?

Yes. Export a workspace backup or profile file, transfer the JSON file securely, import it on the other computer, and configure credentials separately.

### Does Import as New Copy preserve references?

Yes. Provider, gateway, and profile references are remapped to the generated IDs, using the actual provider IDs returned by the backend.

### Does importing automatically apply a profile?

No. Profiles are saved only. You must apply a profile through the existing workflow if you want to use it.

### Are provider-card logo settings included?

Yes. Each custom or adopted provider stores one of exactly three choices—**Fetch from URL**, **Upload file**, or **Use initials**—and the workspace backup exports and imports that same choice. Safe uploaded image data URLs are preserved; unsafe data URLs are not. **Keep current** is only an edit action and is not stored in a backup.

### Can I undo an import?

Browser-local gateway and profile changes can be rolled back through **Review Recovery** when a valid snapshot exists. Backend provider records are not deleted by rollback; use **Remove imported workspace** for an explicit, marker-verified cleanup.

### What happens if the browser closes during import?

The recovery journal records the interrupted transaction. After reload, Nexference detects it without automatically rolling back. Use **Review Recovery** to inspect it.

### Are backend provider records automatically deleted during rollback?

No. Rollback restores only browser-local snapshots. The separate **Remove imported workspace** action removes only backend records that still carry the matching transaction import marker.
