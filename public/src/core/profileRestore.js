// Profile Restoration (Phase 5) — saves validated workspace profiles as browser
// records only. It never applies a profile, never touches nx_applied, and never
// writes to the Claude configuration pipeline. Phase 1's validateProfile()
// remains the strict authority for structure and field values.

import { makeProfileId, validateProfile } from './profilePortability.js';
import { captureLocalStorageValues, restoreLocalStorageValues } from './localStorageSnapshot.js';

export const PROFILES_INDEX_KEY = 'nx_profiles';
export const profileRecordKey = (id) => `nx_profile_${id}`;

const SAFE_PROFILE_ID_RE = /^p_[A-Za-z0-9_-]{1,64}$/;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function toSet(value) {
  const out = new Set();
  if (value instanceof Set) {
    for (const item of value) if (typeof item === 'string' && item) out.add(item);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item) out.add(item);
      else if (isPlainObject(item) && typeof item.id === 'string' && item.id) out.add(item.id);
    }
  }
  return out;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length
      && a.every((item, index) => deepEqual(item, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  return keysA.length === keysB.length
    && keysA.every((key, index) => key === keysB[index] && deepEqual(a[key], b[key]));
}

/**
 * Build a save-only profile plan. `resolveProvider(originalId, context)` must
 * return { ok, targetId, reason }. Profiles with an unresolved provider are
 * skipped entirely rather than saved with a dangling reference.
 */
export function buildProfileRestorePlan({
  profiles = [],
  resolveProvider = () => ({ ok: false, reason: 'Provider resolver unavailable' }),
  existingProfileIds = new Set(),
  mode = 'skip',
  makeId = makeProfileId,
} = {}) {
  const plan = {
    ok: true,
    mode,
    entries: [],
    skipped: [],
    errors: [],
    warnings: [],
    providerMappings: {},
  };
  const existingIds = toSet(existingProfileIds);
  const usedIds = new Set(existingIds);

  (Array.isArray(profiles) ? profiles : []).forEach((raw, index) => {
    const label = `Workspace profile ${index}`;
    const validated = validateProfile(raw, label);
    if (!validated.ok) {
      plan.errors.push(...validated.errors);
      return;
    }
    const profile = validated.profile;
    if (mode === 'skip' && existingIds.has(profile.id)) {
      plan.skipped.push({ id: profile.id, name: profile.name, reason: 'Existing profile preserved' });
      return;
    }

    let next = { ...profile };
    if (mode === 'copy') {
      let newId = null;
      for (let attempt = 0; attempt < 100 && !newId; attempt++) {
        let candidate = null;
        try { candidate = makeId({ profile, originalId: profile.id, attempt }); } catch { candidate = null; }
        if (typeof candidate === 'string' && SAFE_PROFILE_ID_RE.test(candidate) && !usedIds.has(candidate)) {
          newId = candidate;
        }
      }
      if (!newId) {
        plan.errors.push(`${label}: unable to generate a collision-free profile id`);
        return;
      }
      usedIds.add(newId);
      next.id = newId;
    }

    if (profile.provider) {
      const resolved = resolveProvider(profile.provider, { mode, allowExisting: true });
      if (!resolved || !resolved.ok) {
        plan.skipped.push({
          id: next.id,
          name: next.name,
          reason: resolved?.reason || 'Provider reference could not be resolved',
        });
        return;
      }
      if (resolved.targetId !== profile.provider) {
        next.provider = resolved.targetId;
        plan.providerMappings[profile.provider] = resolved.targetId;
      }
    }

    plan.entries.push({ originalId: profile.id, profile: next });
  });

  plan.ok = plan.errors.length === 0;
  return plan;
}

function storageIsUsable(storage) {
  return !!storage && typeof storage.listProfiles === 'function'
    && typeof storage.getProfile === 'function' && typeof storage.saveProfile === 'function';
}

/** Execute a profile plan with snapshot restoration of only affected keys. */
export function executeProfileRestore(plan, { storage, rawStorage } = {}) {
  const result = {
    ok: false,
    verified: false,
    restoredFromSnapshot: false,
    saved: [],
    errors: [],
  };
  if (!storageIsUsable(storage)) {
    result.errors.push('Missing profile storage adapter');
    return result;
  }
  if (!plan || !plan.ok) {
    result.errors.push('Invalid profile restore plan');
    return result;
  }
  const keys = [PROFILES_INDEX_KEY, ...plan.entries.map((entry) => profileRecordKey(entry.profile.id))];
  const captured = captureLocalStorageValues(keys, rawStorage || storage);
  result.errors.push(...captured.errors);
  if (captured.errors.length) return result;

  try {
    for (const entry of plan.entries) {
      if (!SAFE_PROFILE_ID_RE.test(entry.profile.id)) throw new Error('Profile id refused by allowlist');
      storage.saveProfile(entry.profile);
      const saved = storage.getProfile(entry.profile.id);
      if (!deepEqual(saved, entry.profile)) throw new Error(`Profile did not verify for ${entry.profile.id}`);
      result.saved.push(entry.profile.id);
    }
    result.ok = true;
    result.verified = true;
    return result;
  } catch (error) {
    const restored = restoreLocalStorageValues(captured.snapshot, rawStorage || storage);
    result.errors.push(`Profile restore failed: ${error?.message || error}`);
    result.errors.push(...restored.errors);
    result.restoredFromSnapshot = restored.ok;
    result.saved = [];
    result.verified = false;
    return result;
  }
}
