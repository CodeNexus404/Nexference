# Nexference Workspace Portability — Manual UAT Checklist

This checklist is for a real user executing manual user acceptance testing in a test workspace.

All scenarios below are currently `NOT RUN`. Phase 7 browser automation is separate evidence and must not be recorded as manual UAT. Do not change a status to `PASS` unless a human actually executed the scenario.

Use non-production test data. Do not paste API keys, proxy tokens, or other credentials into this document.

Allowed statuses: `PASS`, `FAIL`, `NOT RUN`.

## UAT-01 — Export a workspace with custom providers

- **Preconditions:** Settings contains at least one custom provider with safe model metadata. Credentials for that provider exist but are not part of the export.
- **Steps:**
  1. Open **Settings → Workspace Backup**.
  2. Select **Export Workspace**.
  3. Review the **Export workspace** preview and counts.
  4. Select **Download JSON**.
  5. Open the downloaded `nexference-workspace-backup-YYYY-MM-DD.json` file.
- **Expected result:** The file is valid JSON with format `nexference-workspace-backup` and schema version `1`. Custom provider metadata, safe model lists, and each provider's logo setting (`website` / fetch from URL, `file` / upload file, or `initials` / use initials) are present. No API keys, proxy tokens, environment secrets, absolute paths, or unsafe `data:` payloads are present. The summary matches the preview counts.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-02 — Export a workspace with adopted providers

- **Preconditions:** Settings contains at least one adopted provider with safe model metadata.
- **Steps:**
  1. Open **Settings → Workspace Backup**.
  2. Select **Export Workspace**.
  3. Confirm the preview includes adopted provider counts.
  4. Download the JSON file and inspect the `adoptedProviders` category.
- **Expected result:** Adopted provider metadata and safe model lists are present. Unsafe or secret-shaped fields are absent. The export does not alter workspace data.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-03 — Export profiles

- **Preconditions:** At least two configuration profiles exist.
- **Steps:**
  1. Open **Settings → Configuration Profiles**.
  2. Select **Export Profiles** to export a bundle.
  3. Select **Export** on one profile row to export a single profile.
  4. Inspect both JSON files.
- **Expected result:** The bundle is `nexference-profiles.json` with format `nexference-profile-bundle` and version `2`. The single file is `nexference-profile-<id>.json` with format `nexference-profile` and version `1`. Only allowlisted profile fields are present.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-04 — Import into an empty workspace

- **Preconditions:** A valid workspace backup from UAT-01 or UAT-02 is available. The target workspace has no conflicting providers, gateway settings, or profiles.
- **Steps:**
  1. Open **Settings → Workspace Backup**.
  2. Select **Import Workspace** and choose the backup.
  3. Review the **Import workspace** preview.
  4. Select **Confirm import**.
  5. Review **Workspace import complete** and the per-category summary.
- **Expected result:** Providers are imported through the backend first, gateway settings are restored, and profiles are saved. No credential values are restored. Imported profiles are not automatically applied.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-05 — Import with existing providers

- **Preconditions:** The target workspace already contains providers with the same IDs as providers in the backup.
- **Steps:**
  1. Open **Settings → Workspace Backup**.
  2. Select **Import Workspace** and choose the backup.
  3. Review duplicate warnings in the preview.
  4. Leave **Skip mode — preserve existing IDs and settings (recommended)** selected.
  5. Select **Confirm import**.
- **Expected result:** Existing provider records are unchanged. Conflicting imported providers are skipped and counted. No existing record is overwritten.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-06 — Import using Skip Existing

- **Preconditions:** The target workspace has at least one existing profile ID and one existing gateway provider setting that also appear in the backup.
- **Steps:**
  1. Start a workspace import and choose a backup with conflicts.
  2. Select **Skip mode — preserve existing IDs and settings (recommended)**.
  3. Confirm the import.
  4. Inspect existing provider, gateway, and profile records.
- **Expected result:** Existing IDs and gateway settings are preserved. Conflicting providers are skipped. New non-conflicting records may be added. The summary reports skips accurately.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-07 — Import using Import as New Copy

- **Preconditions:** The target workspace has conflicting provider and profile IDs.
- **Steps:**
  1. Start a workspace import and choose the same backup used in UAT-06.
  2. Select **Copy mode — regenerate IDs and remap references**.
  3. Confirm the import.
  4. Inspect imported provider IDs, gateway provider references, and profile provider references.
- **Expected result:** Imported records receive new IDs. Gateway and profile references are remapped to the actual imported provider IDs. Existing records remain unchanged and are not overwritten.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-08 — Verify gateway settings

- **Preconditions:** The backup contains allowlisted gateway settings such as custom format, base URL, selected model, or paid-model flag. The target workspace has different values for at least one provider.
- **Steps:**
  1. Record the target workspace's gateway settings without writing credentials into notes.
  2. Import the backup in the intended mode.
  3. Inspect gateway settings after completion.
  4. Inspect any `gw_key_*` value in the test browser without recording the value.
- **Expected result:** Only allowlisted settings are restored according to the selected mode. `gw_key_*` values are unchanged. Existing settings required by Skip mode remain unchanged.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-09 — Verify profile references

- **Preconditions:** The backup contains profiles with provider and model references that exist in the backup.
- **Steps:**
  1. Import the backup into a workspace where those providers are available.
  2. Open **Settings → Configuration Profiles**.
  3. Inspect imported profile rows and their provider/model references.
- **Expected result:** Profiles are saved with references that point to available providers and models. Missing references are reported as warnings and are not silently invented.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-10 — Confirm profiles are not automatically applied

- **Preconditions:** The target workspace has no active profile selected from the import, or has a known active profile recorded before import.
- **Steps:**
  1. Import a backup containing profiles.
  2. Observe the completion summary and Settings state.
  3. Check whether an apply-profile workflow or active-profile change occurred.
- **Expected result:** Profiles are saved only. No profile is automatically applied and no apply-profile workflow is opened by the import.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-11 — Reject an invalid backup

- **Preconditions:** A text file with invalid JSON or an unsupported schema version is available.
- **Steps:**
  1. Open **Settings → Workspace Backup**.
  2. Select **Import Workspace** and choose the invalid file.
  3. Observe the error.
  4. Recheck workspace data after the error.
- **Expected result:** **Workspace import failed** is shown with a clear reason. No provider import occurs and no browser storage changes.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-11b — Reject an unsafe logo payload

- **Preconditions:** A text file based on a valid workspace backup is available, with a provider `logo.url` changed to an unsafe payload such as `data:text/html;base64,PHNjcmlwdD4=`.
- **Steps:**
  1. Open **Settings → Workspace Backup**.
  2. Select **Import Workspace** and choose the modified file.
  3. Observe the validation error.
  4. Recheck workspace provider records after the error.
- **Expected result:** The import is rejected with an unsafe-URL/validation error. No provider record is written and no browser storage changes. Safe uploaded image data URLs in `logo.url` are not affected by this rejection.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-12 — Interrupt an import and reload

- **Preconditions:** A controlled test environment is available where an import can be interrupted after the journal is created, for example by closing the tab or reloading during the operation. Use a test backup large enough to make this practical.
- **Steps:**
  1. Start a workspace import and confirm it.
  2. Interrupt the browser during the import.
  3. Reload Nexference.
  4. Observe the **Workspace Backup** panel.
- **Expected result:** The interrupted transaction is detected and recovery requires inspection. No automatic rollback or deletion occurs.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** If interruption cannot be produced reliably in the manual environment, leave status as NOT RUN and explain why.

## UAT-13 — Inspect the recovery panel

- **Preconditions:** An interrupted transaction exists from UAT-12.
- **Steps:**
  1. Open **Settings → Workspace Backup → Review Recovery**.
  2. Select **Inspect Details** on the transaction card.
  3. Review the evidence and limitation text.
  4. Reopen the panel and repeat inspection.
- **Expected result:** The panel is read-only until an explicit action is chosen. Details show safe evidence, provider ID mappings, backend status, recorded removal outcome, and the statement that rollback does not delete backend provider records automatically. Repeated inspection does not change data.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-14 — Test browser-local rollback

- **Preconditions:** An interrupted transaction exists with recorded gateway or profile snapshots. No other tab is performing recovery.
- **Steps:**
  1. Open **Settings → Workspace Backup → Review Recovery**.
  2. Select **Roll Back**.
  3. Read the confirmation and confirm the rollback.
  4. Inspect gateway settings, profiles, credentials, unrelated storage, and backend providers.
- **Expected result:** Recorded browser-local snapshots are restored and verified. Newly imported gateway keys and profiles are removed where snapshots existed. Credentials and unrelated settings are unchanged. Backend provider records are not deleted by rollback; the **Remove imported workspace** action remains available for explicit, marker-verified cleanup.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-15 — Verify unrelated settings remain unchanged

- **Preconditions:** Before import, the test workspace has unrelated browser settings and at least one profile not included in the backup.
- **Steps:**
  1. Record the unrelated settings and profile names without including credentials.
  2. Perform a workspace import.
  3. Compare the same settings and profiles after completion.
  4. Repeat after a recovery rollback if UAT-14 was executed.
- **Expected result:** Unrelated settings and profiles are unchanged after import and after rollback.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-16 — Confirm API keys remain untouched

- **Preconditions:** The test browser has gateway API key values configured. Record only their presence or a non-reversible marker, not the values.
- **Steps:**
  1. Note which `gw_key_*` entries exist using a safe marker.
  2. Export a workspace backup and inspect it.
  3. Import a workspace backup.
  4. Check the same `gw_key_*` entries after import and after rollback if applicable.
- **Expected result:** No API key values appear in the export, import request preview, summaries, recovery details, or documentation. The configured keys remain unchanged.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** Do not paste credential values into this document.

## UAT-17 — Verify recovery behavior when Web Locks are unavailable

- **Preconditions:** A controlled browser or test environment where Web Locks are unavailable, busy, or throwing. If this cannot be reproduced manually, keep this test `NOT RUN`.
- **Steps:**
  1. Create an interrupted transaction as in UAT-12.
  2. Open **Review Recovery** in the environment without usable Web Locks.
  3. Attempt **Retry Recovery** or **Roll Back** if offered.
  4. Inspect browser data afterward.
- **Expected result:** Destructive recovery fails closed. No snapshots are restored and no journal entry is committed by the failed action. A generic failure message with a code such as `RECOVERY_LOCK_UNAVAILABLE` or `RECOVERY_LOCK_BUSY` may be shown.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-18 — Round-trip all three provider-card logo settings

- **Preconditions:** The source test workspace has at least three custom providers using **Fetch from URL**, **Upload file** (an allowlisted image), and **Use initials**. The target test workspace does not contain those provider IDs.
- **Steps:**
  1. Export the source workspace and inspect each provider's `logo` object.
  2. Confirm the three choices appear as `website`, `file`, and `initials`, with no fourth `keep` setting.
  3. Import the backup into the target workspace.
  4. Inspect the imported provider records through the API or edit screen.
  5. Open each imported custom provider's edit screen and observe the preselected logo option.
- **Expected result:** All three choices and their safe logo values are restored exactly. An uploaded image remains an allowlisted base64 image URL only in `logo.url`; the initials provider has no logo URL. Each edit screen preselects the same restored choice. No credential is restored or used to fetch a logo.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-19 — Remove backend providers from one imported transaction

- **Preconditions:** A completed import recorded a transaction marker and provider ID mappings. At least one imported provider has not been manually edited or replaced. No other tab is performing recovery or removal.
- **Steps:**
  1. Open **Settings → Workspace Backup → Review Recovery**.
  2. Select **Remove imported workspace** on the transaction card and read the confirmation.
  3. Confirm the removal.
  4. Inspect the imported providers through the API or edit screens, then repeat the removal action.
- **Expected result:** Only provider records that still carry that transaction's import marker are deleted. Missing or unowned records are skipped and remain unchanged. Browser snapshots, credentials, unrelated settings, and curated providers are unchanged. The recovery record reports deleted/skipped counts and verification, and repeating removal reports an idempotent result with no further deletion.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________

## UAT-20 — Import with a stale invalid recovery journal

- **Preconditions:** The active recovery journal contains an invalid or malformed record from an earlier interrupted import.
- **Steps:**
  1. Attempt a workspace import from a known-good backup file.
  2. Confirm the import preview and complete the import.
  3. Inspect the recovery journal keys and the recovery panel afterward.
- **Expected result:** The import proceeds to the provider-import endpoint and completes. The invalid journal is preserved under a quarantine key, a fresh valid journal is written, and no destructive recovery action is taken on the quarantined record.
- **Actual result:** ____________________
- **Status:** NOT RUN
- **Notes:** ____________________
