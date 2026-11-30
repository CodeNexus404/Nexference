// Workspace Recovery (Phase 6) — read-only inspection, controlled browser-local
// rollback, and an explicit user-confirmed backend removal action. Removal never
// trusts IDs alone: the backend deletes only records that still carry the
// transaction marker written by the matching import.

import {
  RECOVERY_JOURNAL_KEY, decodeRecoverySnapshot, isRecoverySnapshotKey,
  isTerminalState, loadRecoveryJournal, makeRecoveryToken, removeRecoveryEntry,
  safeErrorCodes, updateRecoveryEntry,
} from './importRecovery.js';
import { restoreLocalStorageValues } from './localStorageSnapshot.js';

export const BACKEND_ROLLBACK_LIMITATION = 'Backend provider records are not deleted automatically by rollback. The explicit Remove imported workspace action deletes only records that still carry this import transaction marker.';

const activeRollbacks = new Set();
const activeRemovals = new Set();
const SAFE_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SAFE_TX_RE = /^wr_[a-z0-9]{8,32}$/;
const PROVIDER_CHANGED_STATUSES = new Set(['importing', 'completed', 'failed']);
const GATEWAY_CHANGED_STATUSES = new Set(['restoring', 'restored', 'restored-from-snapshot', 'failed']);
const PROFILE_CHANGED_STATUSES = new Set(['restoring', 'saved', 'saved-from-snapshot', 'failed']);
const RECOVERY_LOCK_PREFIX = 'nexference-workspace-recovery';

const uniqueCodes = (codes) => [...new Set(codes.filter(Boolean))].slice(0, 10);

function recoveryLockName(transactionId) {
  return `${RECOVERY_LOCK_PREFIX}:${transactionId}`;
}

// localStorage reads/writes are NOT an atomic compare-and-set across tabs. The
// Web Locks API supplies an origin-wide exclusive lock; ifAvailable avoids queuing
// a destructive operation behind another tab. Unsupported environments fail
// closed rather than restoring snapshots without cross-tab exclusion.
export async function withRecoveryLock(transactionId, navigatorRef, operation) {
  const locks = navigatorRef?.locks;
  if (!locks || typeof locks.request !== 'function') {
    return { ok: false, errors: ['RECOVERY_LOCK_UNAVAILABLE'] };
  }
  let acquired = false;
  let outcome = null;
  try {
    await locks.request(recoveryLockName(transactionId), { ifAvailable: true }, async (lock) => {
      if (!lock) return;
      acquired = true;
      outcome = await operation();
    });
  } catch {
    return { ok: false, errors: ['RECOVERY_LOCK_REQUEST_FAILED'] };
  }
  if (!acquired) return { ok: false, errors: ['RECOVERY_LOCK_BUSY'] };
  return outcome && typeof outcome === 'object' ? outcome : { ok: false, errors: ['RECOVERY_LOCK_FAILED'] };
}

function verifySnapshot(snapshot, rawStorage) {
  if (!rawStorage || typeof rawStorage.getItem !== 'function') return false;
  return Object.entries(snapshot).every(([key, value]) => {
    if (!isRecoverySnapshotKey(key)) return false;
    try {
      const current = rawStorage.getItem(key);
      return current === (value === null || value === undefined ? null : String(value));
    } catch {
      return false;
    }
  });
}

function mayHaveChanged(entry) {
  const categories = [];
  if (PROVIDER_CHANGED_STATUSES.has(entry.providerImport?.status)) categories.push('Providers');
  if (GATEWAY_CHANGED_STATUSES.has(entry.gateway?.status)) categories.push('Gateway');
  if (PROFILE_CHANGED_STATUSES.has(entry.profiles?.status)) categories.push('Profiles');
  return categories;
}

export function buildRecoveryView(entry) {
  const stage = entry?.stage || 'unknown';
  const terminal = isTerminalState(stage);
  const gatewaySnapshot = decodeRecoverySnapshot(entry?.gateway?.snapshot || []);
  const profileSnapshot = decodeRecoverySnapshot(entry?.profiles?.snapshot || []);
  const hasSnapshot = gatewaySnapshot.keys.length > 0 || profileSnapshot.keys.length > 0;
  const stalled = ['rolling-back', 'rollback-required', 'recovery-required', 'failed'].includes(stage);
  const rollbackAllowed = !terminal && hasSnapshot && entry?.recoveryStatus !== 'completed';
  const dismissAllowed = terminal && ['completed', 'rolled-back'].includes(entry?.recoveryStatus);
  const targetIds = (source) => Object.values(source || {})
    .filter((id) => typeof id === 'string' && SAFE_PROVIDER_RE.test(id));
  const customRemovalIds = targetIds(entry?.providerImport?.idMappings?.customProviders);
  const adoptedRemovalIds = targetIds(entry?.providerImport?.idMappings?.adoptedProviders);
  const removableCount = customRemovalIds.length + adoptedRemovalIds.length;
  const removalAllowed = removableCount > 0 && entry?.backend?.status !== 'removed';
  const backendOutcome = entry?.backend?.outcome || {};
  return {
    transactionId: entry?.transactionId || null,
    startedAt: entry?.createdAt || null,
    updatedAt: entry?.updatedAt || null,
    mode: entry?.mode || null,
    stage,
    lastCompletedStage: entry?.lastCompletedStage || null,
    providerStatus: entry?.providerImport?.status || 'unknown',
    gatewayStatus: entry?.gateway?.status || 'unknown',
    profileStatus: entry?.profiles?.status || 'unknown',
    recoveryStatus: entry?.recoveryStatus || 'unknown',
    providerMappings: {
      customProviders: Object.keys(entry?.providerImport?.idMappings?.customProviders || {}).length,
      adoptedProviders: Object.keys(entry?.providerImport?.idMappings?.adoptedProviders || {}).length,
    },
    providerMappingEntries: [
      ...Object.entries(entry?.providerImport?.idMappings?.customProviders || {}).map(([from, to]) => `custom: ${from} → ${to}`),
      ...Object.entries(entry?.providerImport?.idMappings?.adoptedProviders || {}).map(([from, to]) => `adopted: ${from} → ${to}`),
    ],
    gatewaySnapshotKeys: gatewaySnapshot.keys.length,
    profileSnapshotKeys: profileSnapshot.keys.length,
    changedCategories: mayHaveChanged(entry || {}),
    backend: {
      status: entry?.backend?.status || 'not-attempted',
      automaticDeletionSupported: false,
      explicitRemovalSupported: removalAllowed,
      removableCount,
      outcome: {
        customProviders: Number(backendOutcome.customProviders) || 0,
        adoptedProviders: Number(backendOutcome.adoptedProviders) || 0,
        skipped: Number(backendOutcome.skipped) || 0,
        failed: Number(backendOutcome.failed) || 0,
        verified: backendOutcome.verified === true,
      },
      limitation: BACKEND_ROLLBACK_LIMITATION,
    },
    warnings: [
      'Browser storage and backend provider stores are separate, non-atomic boundaries.',
      BACKEND_ROLLBACK_LIMITATION,
      ...(removalAllowed ? ['Backend removal is irreversible and requires explicit confirmation.'] : []),
    ],
    errors: uniqueCodes([
      ...(entry?.providerImport?.errorCodes || []),
      ...(entry?.gateway?.errorCodes || []),
      ...(entry?.profiles?.errorCodes || []),
      ...(entry?.backend?.errorCodes || []),
    ]),
    actions: {
      inspect: true,
      rollback: rollbackAllowed,
      resume: rollbackAllowed && stalled,
      retry: !terminal,
      dismiss: dismissAllowed,
      removeImported: removalAllowed,
    },
  };
}

export function inspectRecovery({ storage } = {}) {
  const loaded = loadRecoveryJournal(storage);
  const result = {
    ok: loaded.ok,
    journalKey: RECOVERY_JOURNAL_KEY,
    transactions: (loaded.entries || []).map(buildRecoveryView),
    invalidCount: loaded.invalidCount || 0,
    errors: uniqueCodes((loaded.errors || []).map((entry) => entry.code)),
    hasEvidence: loaded.raw !== null && loaded.raw !== undefined,
  };
  result.transactions.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  return result;
}

function categoryRollbackState({ entry, name, storage, rawStorage, codes }) {
  const section = entry[name] || {};
  const decoded = decodeRecoverySnapshot(section.snapshot || [], `${name}.snapshot`);
  const changedStatuses = name === 'gateway' ? GATEWAY_CHANGED_STATUSES : PROFILE_CHANGED_STATUSES;
  const mayWrite = changedStatuses.has(section.status);
  const hasKeys = decoded.keys.length > 0;

  if (!mayWrite && !hasKeys) {
    return {
      status: 'not-attempted',
      verified: true,
      keys: [],
      codes,
      errors: [],
    };
  }
  if (!decoded.ok || !hasKeys) {
    codes.push(name === 'gateway' ? 'GATEWAY_SNAPSHOT_MISSING' : 'PROFILE_SNAPSHOT_MISSING');
    return {
      status: 'missing-snapshot',
      verified: false,
      keys: [],
      codes,
      errors: decoded.errors.map((problem) => problem.code),
    };
  }
  const restored = restoreLocalStorageValues(decoded.snapshot, rawStorage);
  const verified = restored.ok && verifySnapshot(decoded.snapshot, rawStorage);
  if (!verified) codes.push(name === 'gateway' ? 'GATEWAY_RESTORE_FAILED' : 'PROFILE_RESTORE_FAILED');
  return {
    status: verified ? 'restored' : 'failed',
    verified,
    keys: decoded.keys,
    codes,
    errors: (restored.errors || []).map(() => name === 'gateway' ? 'GATEWAY_WRITE_FAILED' : 'PROFILE_WRITE_FAILED'),
  };
}

export async function rollbackWorkspaceTransaction({
  transactionId,
  storage,
  rawStorage,
  profileStorage,
  expectedToken,
  navigator: navigatorRef = globalThis.navigator,
} = {}) {
  if (typeof transactionId !== 'string' || !transactionId) {
    return { ok: false, errors: ['INVALID_TRANSACTION'] };
  }
  if (activeRollbacks.has(transactionId)) {
    return { ok: false, transactionId, errors: ['CONCURRENT_ROLLBACK'] };
  }
  activeRollbacks.add(transactionId);
  // Yield once after claiming the in-process lock so duplicate calls issued in
  // the same tick observe the lock before either performs destructive writes.
  await Promise.resolve();
  try {
    const guarded = await withRecoveryLock(transactionId, navigatorRef, async () => {
      try {
        const loaded = loadRecoveryJournal(storage);
        if (!loaded.ok) return { ok: false, errors: uniqueCodes((loaded.errors || []).map((entry) => entry.code)) };
        const entry = loaded.entries.find((item) => item.transactionId === transactionId);
        if (!entry) return { ok: false, errors: ['TRANSACTION_NOT_FOUND'] };
        const view = buildRecoveryView(entry);
        if (!view.actions.rollback) return { ok: false, errors: ['ROLLBACK_NOT_ALLOWED'] };

        const token = makeRecoveryToken();
        const begin = updateRecoveryEntry(
          storage,
          transactionId,
          (current) => ({ ...current, stage: 'rolling-back', recoveryStatus: 'rolling-back', recoveryToken: token }),
          { expectedToken: expectedToken !== undefined ? expectedToken : entry.recoveryToken },
        );
        if (!begin.ok) {
          return { ok: false, errors: uniqueCodes(begin.errors.map((problem) => problem.code)), conflict: true };
        }
        const claimed = loadRecoveryJournal(storage);
        const claimedEntry = claimed.ok ? claimed.entries.find((item) => item.transactionId === transactionId) : null;
        if (!claimed.ok || claimedEntry?.recoveryToken !== token) {
          return { ok: false, errors: ['RECOVERY_TOKEN_MISMATCH'], conflict: true };
        }

        const codes = [];
        const gateway = categoryRollbackState({ entry: claimedEntry, name: 'gateway', storage, rawStorage, codes });
        const profiles = categoryRollbackState({ entry: claimedEntry, name: 'profiles', storage: profileStorage, rawStorage, codes });
        const ok = codes.length === 0;
        const finalStage = ok ? 'rolled-back' : 'rollback-required';
        const finalStatus = ok ? 'rolled-back' : 'failed';

        const commit = updateRecoveryEntry(
          storage,
          transactionId,
          (current) => ({
            ...current,
            stage: finalStage,
            recoveryStatus: finalStatus,
            recoveryToken: undefined,
            gateway: {
              ...current.gateway,
              outcome: { ...current.gateway.outcome, rollbackStatus: gateway.status, verified: gateway.verified },
              errorCodes: uniqueCodes([...current.gateway.errorCodes, ...gateway.errors]),
            },
            profiles: {
              ...current.profiles,
              outcome: { ...current.profiles.outcome, rollbackStatus: profiles.status, verified: profiles.verified },
              errorCodes: uniqueCodes([...current.profiles.errorCodes, ...profiles.errors]),
            },
            backend: { ...current.backend, status: 'manual-required' },
          }),
          { expectedToken: token },
        );

        const persisted = loadRecoveryJournal(storage);
        const persistedEntry = persisted.ok ? persisted.entries.find((item) => item.transactionId === transactionId) : null;
        const persistedOk = persisted.ok
          && persistedEntry?.stage === finalStage
          && persistedEntry?.recoveryStatus === finalStatus
          && persistedEntry?.recoveryToken === undefined;
        const finalErrors = uniqueCodes([
          ...codes,
          ...(commit.ok ? [] : commit.errors.map((problem) => problem.code)),
          ...(persistedOk ? [] : ['RECOVERY_COMMIT_VERIFICATION_FAILED']),
        ]);
        return {
          ok: ok && commit.ok && persistedOk,
          gateway: { status: gateway.status, verified: gateway.verified, keys: gateway.keys },
          profiles: { status: profiles.status, verified: profiles.verified, keys: profiles.keys },
          backend: { status: 'manual-required', automaticDeletionSupported: false, limitation: BACKEND_ROLLBACK_LIMITATION },
          errors: finalErrors,
        };
      } catch {
        return { ok: false, errors: ['RECOVERY_EXECUTION_FAILED'] };
      }
    });
    return { ...guarded, transactionId };
  } finally {
    activeRollbacks.delete(transactionId);
  }
}

export async function retryWorkspaceRecovery({
  transactionId,
  storage,
  rawStorage,
  profileStorage,
  navigator: navigatorRef = globalThis.navigator,
} = {}) {
  const inspection = inspectRecovery({ storage });
  const entry = inspection.transactions.find((item) => item.transactionId === transactionId);
  if (!entry) return { ok: false, errors: ['TRANSACTION_NOT_FOUND'], inspection };
  if (entry.actions.rollback && (entry.stage === 'rolling-back' || entry.stage === 'rollback-required' || entry.recoveryStatus === 'recovery-required')) {
    return rollbackWorkspaceTransaction({ transactionId, storage, rawStorage, profileStorage, navigator: navigatorRef });
  }
  return {
    ok: true,
    action: 'inspected',
    transactionId,
    inspection,
    errors: [],
    message: 'NO_DESTRUCTIVE_RECOVERY_REQUIRED',
  };
}

export async function dismissRecoveryRecord({
  transactionId,
  storage,
  navigator: navigatorRef = globalThis.navigator,
} = {}) {
  if (typeof transactionId !== 'string' || !transactionId) return { ok: false, errors: ['INVALID_TRANSACTION'] };
  const guarded = await withRecoveryLock(transactionId, navigatorRef, async () => {
    const loaded = loadRecoveryJournal(storage);
    if (!loaded.ok) return { ok: false, errors: uniqueCodes((loaded.errors || []).map((entry) => entry.code)) };
    const entry = loaded.entries.find((item) => item.transactionId === transactionId);
    if (!entry) return { ok: false, errors: ['TRANSACTION_NOT_FOUND'] };
    if (!buildRecoveryView(entry).actions.dismiss) return { ok: false, errors: ['DISMISS_NOT_ALLOWED'] };
    return removeRecoveryEntry(transactionId, storage);
  });
  return { ...guarded, transactionId };
}

function removalIdsFromEntry(entry) {
  const collect = (source) => Object.values(source || {})
    .filter((id) => typeof id === 'string' && SAFE_PROVIDER_RE.test(id));
  return {
    customIds: collect(entry?.providerImport?.idMappings?.customProviders),
    adoptedIds: collect(entry?.providerImport?.idMappings?.adoptedProviders),
  };
}

function safeCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function removalOutcome(payload, targetCount) {
  const skippedFields = ['customNotFound', 'customNotOwned', 'adoptedNotFound', 'adoptedNotOwned'];
  const skipped = skippedFields.reduce((total, field) => total + safeCount(payload?.skipped?.[field]), 0);
  const customProviders = safeCount(payload?.deleted?.customProviders);
  const adoptedProviders = safeCount(payload?.deleted?.adoptedProviders);
  const verified = payload?.verification?.customProviders === true
    && payload?.verification?.adoptedProviders === true;
  return {
    customProviders,
    adoptedProviders,
    skipped,
    failed: Math.max(0, targetCount - customProviders - adoptedProviders - skipped),
    verified,
  };
}

function updateBackendEntry(storage, transactionId, mutate) {
  return updateRecoveryEntry(storage, transactionId, (current) => ({
    ...current,
    backend: { ...current.backend, ...mutate(current.backend) },
  }));
}

/**
 * Explicitly remove backend providers created by one import transaction. The
 * browser only supplies ids recorded in the journal; the backend decides
 * whether each record is still owned by this transaction.
 */
export async function removeImportedWorkspace({
  transactionId,
  storage,
  fetchImpl = globalThis.fetch,
  navigator: navigatorRef = globalThis.navigator,
} = {}) {
  if (typeof transactionId !== 'string' || !SAFE_TX_RE.test(transactionId)) {
    return { ok: false, errors: ['INVALID_TRANSACTION'] };
  }
  if (activeRemovals.has(transactionId)) {
    return { ok: false, transactionId, errors: ['CONCURRENT_REMOVAL'] };
  }
  activeRemovals.add(transactionId);
  await Promise.resolve();
  try {
    const guarded = await withRecoveryLock(transactionId, navigatorRef, async () => {
      const loaded = loadRecoveryJournal(storage);
      if (!loaded.ok) return { ok: false, errors: uniqueCodes((loaded.errors || []).map((entry) => entry.code)) };
      const entry = loaded.entries.find((item) => item.transactionId === transactionId);
      if (!entry) return { ok: false, errors: ['TRANSACTION_NOT_FOUND'] };

      const recorded = entry.backend?.outcome || {};
      const recordedOutcome = {
        customProviders: safeCount(recorded.customProviders),
        adoptedProviders: safeCount(recorded.adoptedProviders),
        skipped: safeCount(recorded.skipped),
        failed: safeCount(recorded.failed),
        verified: recorded.verified === true,
      };
      if (entry.backend?.status === 'removed') {
        return {
          ok: true, idempotent: true, status: 'removed', deleted: recordedOutcome,
          skipped: recordedOutcome.skipped, verification: recordedOutcome.verified, errors: [],
        };
      }
      const view = buildRecoveryView(entry);
      if (!view.actions.removeImported) return { ok: false, errors: ['REMOVAL_NOT_ALLOWED'] };
      if (typeof fetchImpl !== 'function') return { ok: false, errors: ['REMOVAL_FETCH_UNAVAILABLE'] };

      const { customIds, adoptedIds } = removalIdsFromEntry(entry);
      const targetCount = customIds.length + adoptedIds.length;
      const begin = updateBackendEntry(storage, transactionId, (backend) => ({
        status: 'removing',
        errorCodes: uniqueCodes(backend.errorCodes.filter((code) => code !== 'REMOVAL_FAILED')),
      }));
      if (!begin.ok) {
        return { ok: false, errors: uniqueCodes(begin.errors.map((problem) => problem.code)) };
      }

      const finish = (status, outcome, codes, requestedOk) => {
        const commit = updateBackendEntry(storage, transactionId, (backend) => ({
          status,
          outcome,
          errorCodes: uniqueCodes([...backend.errorCodes, ...codes]),
        }));
        const persisted = loadRecoveryJournal(storage);
        const persistedEntry = persisted.ok
          ? persisted.entries.find((item) => item.transactionId === transactionId) : null;
        const persistedOutcome = persistedEntry?.backend?.outcome || {};
        const outcomeMatches = ['customProviders', 'adoptedProviders', 'skipped', 'failed']
          .every((field) => Number(persistedOutcome[field]) === outcome[field])
          && persistedOutcome.verified === outcome.verified;
        const persistedOk = persisted.ok && persistedEntry?.backend?.status === status && outcomeMatches;
        const finalErrors = uniqueCodes([
          ...codes,
          ...(commit.ok ? [] : commit.errors.map((problem) => problem.code)),
          ...(persistedOk ? [] : ['REMOVAL_COMMIT_VERIFICATION_FAILED']),
        ]);
        return {
          ok: requestedOk === true && commit.ok && persistedOk,
          status,
          deleted: { customProviders: outcome.customProviders, adoptedProviders: outcome.adoptedProviders },
          skipped: outcome.skipped,
          verification: outcome.verified,
          errors: finalErrors,
        };
      };

      let response;
      let payload;
      try {
        response = await fetchImpl('/api/provider-import/rollback', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transactionId, customIds, adoptedIds }),
        });
        try { payload = await response.json(); }
        catch { payload = null; }
      } catch {
        return finish('failed', removalOutcome(null, targetCount), ['REMOVAL_REQUEST_FAILED'], false);
      }

      const outcome = removalOutcome(payload, targetCount);
      const codes = safeErrorCodes(payload?.errors);
      const requestOk = response?.ok === true && payload?.ok === true;
      if (!requestOk && !codes.length) codes.push('REMOVAL_REQUEST_FAILED');
      if (requestOk && !outcome.verified) codes.push('REMOVAL_VERIFICATION_FAILED');
      const status = requestOk && outcome.verified
        ? 'removed'
        : (outcome.customProviders + outcome.adoptedProviders > 0 ? 'partial' : 'failed');
      return finish(status, outcome, codes, requestOk && outcome.verified);
    });
    return { ...guarded, transactionId };
  } finally {
    activeRemovals.delete(transactionId);
  }
}
