// Workspace Restoration (Phase 5) — orchestrates browser-side restoration of
// gateway settings and configuration profiles AFTER Phase 4 provider import has
// returned successfully. It never imports providers itself; the caller supplies
// the actual Phase 4 result and uses that result's idMappings, not preview IDs.
//
// Provider stores and localStorage are separate boundaries. This module reports
// per-category outcomes and explicitly marks the operation non-atomic.

import { normalizeGatewayFormat, buildGatewayRestorePlan, executeGatewayRestore } from './gatewayRestore.js';
import { PROFILES_INDEX_KEY, buildProfileRestorePlan, executeProfileRestore } from './profileRestore.js';
import { quarantineInvalidRecoveryJournal } from './importRecovery.js';

const SAFE_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Phase 6 journal hooks are optional and injected. Existing Phase 1–5 callers
// remain unchanged; a journal is only created by the UI or by recovery tests.
function recoveryCodes(result) {
  return (Array.isArray(result?.errors) ? result.errors : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.code))
    .filter((code) => typeof code === 'string' && code)
    .slice(0, 10);
}

function noteRecoveryFailure(collection, result, prefix) {
  for (const code of recoveryCodes(result)) collection.push(`${prefix}: ${code}`);
}

function toSet(value) {
  const out = new Set();
  if (value instanceof Set) {
    for (const item of value) if (typeof item === 'string' && item) out.add(item);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item) out.add(item);
      else if (isPlainObject(item) && typeof item.id === 'string' && item.id) out.add(item.id);
      else if (isPlainObject(item) && typeof item.provider === 'string' && item.provider) out.add(item.provider);
    }
  }
  return out;
}

function getDocument(parsed) {
  if (!parsed) return null;
  if (isPlainObject(parsed.document)) return parsed.document;
  if (parsed.ok === true && isPlainObject(parsed.workspace)) return parsed;
  return null;
}

function compactProviderSummary(providerResult) {
  const result = isPlainObject(providerResult) ? providerResult : {};
  return {
    ok: result.ok === true,
    mode: result.mode || null,
    imported: isPlainObject(result.imported) ? { ...result.imported } : {},
    skipped: isPlainObject(result.skipped) ? { ...result.skipped } : {},
    failed: isPlainObject(result.failed) ? { ...result.failed } : {},
    warningCount: Array.isArray(result.warnings) ? result.warnings.length : 0,
    errorCount: Array.isArray(result.errors) ? result.errors.length : 0,
  };
}

function safeProviderErrors(errors) {
  return (Array.isArray(errors) ? errors : []).slice(0, 10).map((entry) => {
    if (typeof entry === 'string') return 'Provider import failed';
    const code = typeof entry?.code === 'string' ? entry.code : 'PROVIDER_IMPORT_FAILED';
    const path = typeof entry?.path === 'string' ? ` (${entry.path})` : '';
    return `${code}${path}`;
  });
}

// The Phase 4 response is the only source of copy-mode provider ids.
function collectActualMappings(providerResult) {
  const mappings = { customProviders: {}, adoptedProviders: {} };
  const warnings = [];
  for (const category of Object.keys(mappings)) {
    const source = providerResult?.idMappings?.[category];
    if (!isPlainObject(source)) continue;
    for (const [originalId, targetId] of Object.entries(source)) {
      if (!SAFE_PROVIDER_RE.test(originalId) || typeof targetId !== 'string' || !SAFE_PROVIDER_RE.test(targetId)) {
        warnings.push(`Ignored an invalid provider mapping in ${category}`);
        continue;
      }
      mappings[category][originalId] = targetId;
    }
  }
  return { mappings, warnings };
}

function deriveExisting(existing, options) {
  const source = isPlainObject(existing) ? existing : {};
  const storage = options.storage;
  const rawStorage = options.rawStorage;
  const profileIds = toSet(source.profileIds);
  if (!profileIds.size && typeof storage?.listProfiles === 'function') {
    for (const profile of storage.listProfiles() || []) {
      if (isPlainObject(profile) && typeof profile.id === 'string') profileIds.add(profile.id);
    }
  }
  let gatewayCustomFormat = source.gatewayCustomFormat;
  if (gatewayCustomFormat === undefined && rawStorage && typeof rawStorage.getItem === 'function') {
    try { gatewayCustomFormat = normalizeGatewayFormat(rawStorage.getItem('gw_custom_format')); } catch { gatewayCustomFormat = null; }
  }
  return {
    ...source,
    knownProviderIds: toSet(source.knownProviderIds),
    profileIds,
    gatewayProviderIds: toSet(source.gatewayProviderIds),
    gatewayCustomFormat: gatewayCustomFormat || null,
  };
}

function createResolver({ mode, mappings, backupProviderIds, knownBefore, knownAfter }) {
  const allMappedIds = {
    ...mappings.customProviders,
    ...mappings.adoptedProviders,
  };
  return (originalId, context = {}) => {
    if (typeof originalId !== 'string' || !originalId) return { ok: false, reason: 'Missing provider reference' };
    const inBackup = backupProviderIds.has(originalId);
    if (mode === 'copy') {
      if (inBackup) {
        const targetId = allMappedIds[originalId];
        if (!targetId) return { ok: false, reason: 'Provider was not imported in copy mode' };
        if (!knownAfter.has(targetId)) return { ok: false, reason: 'Mapped provider could not be verified' };
        return { ok: true, targetId, remapped: targetId !== originalId };
      }
      if (knownAfter.has(originalId)) return { ok: true, targetId: originalId, remapped: false };
      return { ok: false, reason: 'Provider reference is unknown' };
    }
    if (!knownAfter.has(originalId)) return { ok: false, reason: 'Provider reference is unknown' };
    if (context.allowExisting === false && knownBefore.has(originalId)) {
      return { ok: false, reason: 'Existing provider settings preserved' };
    }
    return { ok: true, targetId: originalId, remapped: false };
  };
}

function categoryStatus(executed, plannedCount, { snapshotLabel = 'restored' } = {}) {
  if (!executed) return 'not-attempted';
  if (!executed.ok) return executed.restoredFromSnapshot ? `${snapshotLabel}-from-snapshot` : 'failed';
  return plannedCount ? snapshotLabel : 'no-op';
}

/**
 * Restore gateway settings and profiles using an actual Phase 4 result.
 * Returns a detailed, credential-free summary. No provider import is performed.
 */
export function executeWorkspaceRestore({ parsed, plan, providerResult, options = {} } = {}) {
  const document = getDocument(parsed);
  const summary = {
    ok: false,
    atomic: false,
    mode: providerResult?.mode || options.mode || plan?.mode || 'skip',
    steps: ['gateway-restore', 'profile-restore', 'verify'],
    providers: compactProviderSummary(providerResult),
    categories: {
      providers: { status: 'failed', note: 'Provider import did not complete successfully' },
      gateway: { status: 'not-attempted' },
      profiles: { status: 'not-attempted' },
    },
    gateway: null,
    profiles: null,
    verification: { gateway: false, profiles: false },
    warnings: [],
    errors: [],
  };

  if (!document) {
    summary.errors.push('Validated workspace backup is unavailable');
    return summary;
  }
  if (!isPlainObject(providerResult) || providerResult.ok !== true) {
    summary.errors.push(...safeProviderErrors(providerResult?.errors));
    if (!summary.errors.length) summary.errors.push('Provider import failed; dependent data was not restored');
    return summary;
  }

  const mode = ['skip', 'copy'].includes(summary.mode) ? summary.mode : 'skip';
  summary.mode = mode;
  const { mappings, warnings: mappingWarnings } = collectActualMappings(providerResult);
  summary.warnings.push(...mappingWarnings);

  const workspace = document.workspace || {};
  const backupProviderIds = new Set([
    ...(workspace.customProviders || []).map((provider) => provider?.id).filter(Boolean),
    ...(workspace.adoptedProviders || []).map((provider) => provider?.id).filter(Boolean),
  ]);
  const existing = deriveExisting(options.existing, options);
  const knownBefore = existing.knownProviderIds;
  const suppliedAfter = options.knownProviderIdsAfter;
  const knownAfter = suppliedAfter !== undefined && suppliedAfter !== null
    ? toSet(suppliedAfter)
    : new Set([
      ...knownBefore,
      ...Object.values(mappings.customProviders),
      ...Object.values(mappings.adoptedProviders),
    ]);
  const resolveProvider = createResolver({ mode, mappings, backupProviderIds, knownBefore, knownAfter });

  const partialFailure = (providerResult.failed?.total || 0) > 0;
  if (partialFailure) {
    summary.warnings.push('Some provider records failed; dependent references were skipped when unresolved');
  }

  const gatewayPlan = buildGatewayRestorePlan({
    gateway: workspace.gateway,
    resolveProvider,
    existingGatewayProviderIds: existing.gatewayProviderIds,
    existingCustomFormat: existing.gatewayCustomFormat,
    mode,
  });

  const gatewayStage = typeof options.recovery?.stage === 'function'
    ? options.recovery.stage('gateway-restoring')
    : null;
  if (gatewayStage && gatewayStage.ok === false) {
    summary.errors.push('RECOVERY_JOURNAL_STAGE_FAILED');
    noteRecoveryFailure(summary.errors, gatewayStage, 'Recovery');
    return summary;
  }
  if (typeof options.recovery?.snapshotGateway === 'function') {
    const captured = options.recovery.snapshotGateway({
      keys: gatewayPlan.writes.map((write) => write.key),
    });
    if (captured && captured.ok === false) {
      options.recovery?.fail?.(['RECOVERY_SNAPSHOT_FAILED']);
      summary.errors.push('RECOVERY_SNAPSHOT_FAILED');
      noteRecoveryFailure(summary.errors, captured, 'Recovery');
      return summary;
    }
  }

  const gatewayExecuted = gatewayPlan.writes.length
    ? executeGatewayRestore(gatewayPlan, { storage: options.rawStorage })
    : { ok: true, verified: true, restoredFromSnapshot: false, writes: [], errors: [] };
  if (typeof options.recovery?.gatewayOutcome === 'function') {
    const recorded = options.recovery.gatewayOutcome({ plan: gatewayPlan, executed: gatewayExecuted });
    if (recorded && recorded.ok === false) noteRecoveryFailure(summary.warnings, recorded, 'Recovery journal');
  }
  summary.gateway = {
    plan: gatewayPlan,
    executed: gatewayExecuted,
    restored: gatewayExecuted.writes.length,
    skipped: gatewayPlan.skipped.length,
    invalid: gatewayPlan.errors.length,
  };
  summary.verification.gateway = gatewayExecuted.verified === true;
  summary.categories.gateway = {
    status: categoryStatus(gatewayExecuted, gatewayPlan.writes.length, { snapshotLabel: 'restored' }),
    restored: gatewayExecuted.writes.length,
    skipped: gatewayPlan.skipped.length,
    invalid: gatewayPlan.errors.length,
    snapshotRestored: !!gatewayExecuted.restoredFromSnapshot,
  };

  const profilePlan = buildProfileRestorePlan({
    profiles: workspace.profiles,
    resolveProvider,
    existingProfileIds: existing.profileIds,
    mode,
    makeId: options.makeProfileId,
  });

  const profileStage = typeof options.recovery?.stage === 'function'
    ? options.recovery.stage('profiles-restoring')
    : null;
  if (profileStage && profileStage.ok === false) {
    summary.errors.push('RECOVERY_JOURNAL_STAGE_FAILED');
    noteRecoveryFailure(summary.errors, profileStage, 'Recovery');
    return summary;
  }
  if (typeof options.recovery?.snapshotProfiles === 'function') {
    const captured = options.recovery.snapshotProfiles({
      keys: [PROFILES_INDEX_KEY, ...profilePlan.entries.map((entry) => `nx_profile_${entry.profile.id}`)],
    });
    if (captured && captured.ok === false) {
      options.recovery?.fail?.(['RECOVERY_SNAPSHOT_FAILED']);
      summary.errors.push('RECOVERY_SNAPSHOT_FAILED');
      noteRecoveryFailure(summary.errors, captured, 'Recovery');
      return summary;
    }
  }

  const profileExecuted = executeProfileRestore(profilePlan, {
    storage: options.storage,
    rawStorage: options.rawStorage,
  });
  if (typeof options.recovery?.profileOutcome === 'function') {
    const recorded = options.recovery.profileOutcome({ plan: profilePlan, executed: profileExecuted });
    if (recorded && recorded.ok === false) noteRecoveryFailure(summary.warnings, recorded, 'Recovery journal');
  }
  summary.profiles = {
    plan: profilePlan,
    executed: profileExecuted,
    restored: profileExecuted.saved.length,
    skipped: profilePlan.skipped.length,
    invalid: profilePlan.errors.length,
  };
  summary.verification.profiles = profileExecuted.verified === true;
  summary.categories.profiles = {
    status: categoryStatus(profileExecuted, profilePlan.entries.length, { snapshotLabel: 'saved' }),
    restored: profileExecuted.saved.length,
    skipped: profilePlan.skipped.length,
    invalid: profilePlan.errors.length,
    snapshotRestored: !!profileExecuted.restoredFromSnapshot,
  };

  summary.categories.providers = {
    status: 'imported',
    imported: { ...(providerResult.imported || {}) },
    skipped: { ...(providerResult.skipped || {}) },
    failed: { ...(providerResult.failed || {}) },
    note: 'Backend provider stores are a separate persistence boundary',
  };

  summary.warnings.push(...gatewayPlan.warnings, ...profilePlan.warnings);
  summary.errors.push(
    ...gatewayPlan.errors.map((message) => `Gateway: ${message}`),
    ...gatewayExecuted.errors.map((message) => `Gateway: ${message}`),
    ...profilePlan.errors.map((message) => `Profiles: ${message}`),
    ...profileExecuted.errors.map((message) => `Profiles: ${message}`),
  );
  summary.ok = gatewayExecuted.ok && profileExecuted.ok;
  return summary;
}

/**
 * Full client-side workflow: call Phase 4 first, then restore dependent data.
 * `importProviders` and `refreshKnownProviderIds` are injected so the sequence
 * and the use of actual mappings can be tested without a browser.
 */
export async function executeWorkspaceImport({
  parsed,
  plan,
  mode = 'skip',
  existing,
  importProviders,
  refreshKnownProviderIds,
  storage,
  rawStorage,
  makeProfileId,
  recovery,
} = {}) {
  const steps = [];
  const warnings = [];
  if (typeof importProviders !== 'function') {
    return {
      ok: false,
      steps,
      errors: ['Provider import endpoint unavailable'],
      warnings,
      categories: { providers: { status: 'failed' }, gateway: { status: 'not-attempted' }, profiles: { status: 'not-attempted' } },
    };
  }

  // A stale or corrupt recovery journal must not block a new import. Preserve
  // the unusable journal under a quarantine key and retry once; if recovery
  // still cannot start, continue without it and report the limitation.
  let activeRecovery = recovery;
  if (activeRecovery && typeof activeRecovery.begin === 'function') {
    let started;
    try { started = activeRecovery.begin(); }
    catch { started = { ok: false, errors: [{ code: 'RECOVERY_JOURNAL_START_FAILED' }] }; }
    if (started && started.ok === false) {
      const quarantined = quarantineInvalidRecoveryJournal(rawStorage);
      if (quarantined.ok) {
        try { started = activeRecovery.begin(); }
        catch { started = { ok: false, errors: [{ code: 'RECOVERY_JOURNAL_START_FAILED' }] }; }
      }
      if (!started || started.ok !== true) {
        warnings.push(`Recovery journal unavailable — this import cannot be rolled back (${recoveryCodes(started).slice(0, 3).join(', ') || 'RECOVERY_JOURNAL_START_FAILED'})`);
        activeRecovery = null;
      }
    }
  }

  steps.push('provider-import');
  if (activeRecovery && typeof activeRecovery.stage === 'function') {
    const marked = activeRecovery.stage('providers-importing');
    if (marked && marked.ok === false) {
      warnings.push('Recovery journal could not record the import — this import cannot be rolled back');
      noteRecoveryFailure(warnings, marked, 'Recovery journal');
      activeRecovery = null;
    }
  }
  let providerResult;
  try {
    providerResult = await importProviders({
      backup: parsed?.document || null,
      mode,
      idMappings: mode === 'copy'
        ? {
          customProviders: { ...(plan?.idMappings?.customProviders || {}) },
          adoptedProviders: { ...(plan?.idMappings?.adoptedProviders || {}) },
        }
        : {},
    });
  } catch {
    providerResult = { ok: false, errors: [{ code: 'PROVIDER_IMPORT_REQUEST_FAILED', path: 'request' }] };
  }
  steps.push('provider-import-result');
  if (activeRecovery && typeof activeRecovery.providerImport === 'function') {
    const recorded = activeRecovery.providerImport({ result: providerResult });
    if (recorded && recorded.ok === false) noteRecoveryFailure(warnings, recorded, 'Recovery journal');
  }

  if (!isPlainObject(providerResult) || providerResult.ok !== true) {
    if (activeRecovery && typeof activeRecovery.fail === 'function') activeRecovery.fail(['PROVIDER_IMPORT_FAILED']);
    return {
      ok: false,
      steps,
      providerResult: compactProviderSummary(providerResult),
      errors: safeProviderErrors(providerResult?.errors).length
        ? safeProviderErrors(providerResult.errors)
        : ['Provider import failed; dependent data was not restored'],
      warnings,
      categories: {
        providers: { status: 'failed' },
        gateway: { status: 'not-attempted' },
        profiles: { status: 'not-attempted' },
      },
    };
  }

  steps.push('refresh-known-providers');
  // null means "not verified": executeWorkspaceRestore will derive a conservative
  // set from the Phase 4 mappings instead of treating an empty refresh as proof.
  let knownProviderIdsAfter = null;
  if (typeof refreshKnownProviderIds === 'function') {
    try {
      knownProviderIdsAfter = await refreshKnownProviderIds();
    } catch {
      knownProviderIdsAfter = null;
      warnings.push('Provider indices could not be refreshed; restoration used the Phase 4 mappings only');
    }
  }

  steps.push('gateway-restore');
  steps.push('profile-restore');
  const restored = executeWorkspaceRestore({
    parsed,
    plan,
    providerResult,
    options: {
      mode,
      existing,
      storage,
      rawStorage,
      makeProfileId,
      knownProviderIdsAfter,
      recovery: activeRecovery,
    },
  });
  steps.push('verify');
  if (activeRecovery && typeof activeRecovery.finish === 'function') {
    const finished = activeRecovery.finish({ ok: restored.ok === true, errors: restored.errors });
    if (finished && finished.ok === false) noteRecoveryFailure(warnings, finished, 'Recovery journal');
  }
  return {
    ...restored,
    steps,
    providerResult: compactProviderSummary(providerResult),
    warnings: [...warnings, ...(restored.warnings || [])],
  };
}
