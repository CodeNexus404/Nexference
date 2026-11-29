// Configuration Profile Portability (Phase 1) — validation and planning for
// browser-local profile import/export. This module is deliberately pure: it does
// not touch localStorage, the provider registry, the backend, or the protected
// Claude configuration pipeline. Callers pass in the Storage object and the set
// of known provider ids so the same rules can be tested outside the browser.
//
// Profiles remain references only: client, connection, provider/runtime, model.
// No credentials, settings.json content, or backup data is ever included.

export const PROFILE_IMPORT_LIMIT_BYTES = 1024 * 1024; // 1 MiB
export const PROFILE_IMPORT_LIMIT_CHARS = 1_000_000;
export const MAX_PROFILES_PER_FILE = 200;

export const PROFILE_KIND = 'nexference-profile';
export const BUNDLE_KIND = 'nexference-profile-bundle';
export const SINGLE_VERSION = 1;
export const BUNDLE_VERSION = 2;
export const SUPPORTED_BUNDLE_VERSIONS = [1, 2];
export const APP_VERSION = '2.4.0';

const PROFILE_FIELDS = ['id', 'name', 'client', 'connectionType', 'sourceType', 'provider', 'runtime', 'model'];
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_KEY_RE = /(^|[_-])(api[_-]?key|key|token|secret|password|passwd|credential|credentials|authorization|auth|private[_-]?key|access[_-]?key|session)([_-]|$)/i;
const SAFE_ID_RE = /^p_[A-Za-z0-9_-]{1,64}$/;
const SAFE_NAME_RE = /^[^\u0000-\u001F<>]{1,100}$/;
// Provider ids may include ":" (dyn:/cst:) and model ids may include "/".
const SAFE_REF_RE = /^[^\u0000-\u001F<>"'\\]{1,200}$/;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function uniq(values) {
  return [...new Set(values.filter(Boolean))];
}

function fail(errors) {
  return { ok: false, errors: uniq(errors), warnings: [] };
}

function describeKeyPath(path) {
  return path || 'root';
}

// Walk the raw parsed JSON. JSON.parse() creates real own keys named
// "__proto__", "constructor" and "prototype"; Object.keys() is the only safe way
// to see them. Reject secret-shaped names before allowlist validation so the
// error explains exactly why a file was refused.
export function collectUnsafeKeys(value, prefix = '') {
  const issues = [];
  const seen = new WeakSet();
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    for (const key of Object.keys(node)) {
      const p = path ? `${path}.${key}` : key;
      if (DANGEROUS_KEYS.has(key)) {
        issues.push(`Dangerous key rejected: ${describeKeyPath(p)}`);
      } else if (SECRET_KEY_RE.test(key)) {
        issues.push(`Secret-shaped field rejected: ${describeKeyPath(p)}`);
      }
      walk(node[key], p);
    }
  };
  walk(value, prefix);
  return uniq(issues);
}

function validateRef(value, field, errors, { required = false } = {}) {
  if (value === null || value === undefined || value === '') {
    if (required) errors.push(`${field} is required`);
    return null;
  }
  if (typeof value !== 'string') {
    errors.push(`${field} must be a string or null`);
    return null;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) errors.push(`${field} is required`);
    return null;
  }
  if (!SAFE_REF_RE.test(trimmed)) {
    errors.push(`${field} contains unsupported characters`);
    return null;
  }
  return trimmed;
}

// Validate one profile against the strict allowlist and return a clean copy.
// Unknown fields (including secret-shaped ones) are rejected, never copied.
export function validateProfile(input, label = 'profile') {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: [`${label} must be a JSON object`], profile: null };
  }

  for (const key of Object.keys(input)) {
    if (!PROFILE_FIELDS.includes(key)) {
      errors.push(SECRET_KEY_RE.test(key)
        ? `${label}: secret-shaped field rejected (${key})`
        : `${label}: unknown field rejected (${key})`);
    }
  }

  const id = input.id;
  if (typeof id !== 'string' || !SAFE_ID_RE.test(id)) {
    errors.push(`${label}: malformed id (expected p_ followed by letters, digits, _ or -)`);
  }

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!SAFE_NAME_RE.test(name)) {
    errors.push(`${label}: name is required and must not contain control characters or angle brackets`);
  }

  const client = validateRef(input.client, `${label}: client`, errors, { required: true });
  const connectionType = validateRef(input.connectionType, `${label}: connectionType`, errors, { required: true });
  const sourceType = validateRef(input.sourceType, `${label}: sourceType`, errors);
  const provider = validateRef(input.provider, `${label}: provider`, errors);
  const runtime = validateRef(input.runtime, `${label}: runtime`, errors);
  const model = validateRef(input.model, `${label}: model`, errors);

  if (!provider && !runtime) {
    errors.push(`${label}: provider or runtime is required`);
  }
  if (sourceType && connectionType && sourceType !== connectionType) {
    errors.push(`${label}: sourceType must match connectionType`);
  }

  if (errors.length) return { ok: false, errors: uniq(errors), profile: null };

  const profile = { id, name, client, connectionType };
  if (sourceType) profile.sourceType = sourceType;
  if (provider) profile.provider = provider;
  if (runtime) profile.runtime = runtime;
  if (model) profile.model = model;
  return { ok: true, errors: [], profile };
}

function checkWrapperKeys(data, allowed, label, errors) {
  for (const key of Object.keys(data)) {
    if (!allowed.includes(key)) errors.push(`${label}: unknown field rejected (${key})`);
  }
}

function checkVersion(value, label, errors) {
  if (!Number.isInteger(value)) {
    errors.push(`${label}: version must be an integer`);
    return null;
  }
  return value;
}

// Parse a decoded document. Accepts the original single-profile shape, the
// original v1 bundle, and the new versioned v2 bundle. Unknown shapes are
// refused rather than guessed at.
export function parseProfileDocument(data) {
  const unsafe = collectUnsafeKeys(data);
  if (unsafe.length) return fail(unsafe);
  if (!isPlainObject(data)) return fail(['Profile file root must be a JSON object']);

  const errors = [];
  let rawProfiles = [];
  let format = null;
  let version = null;

  if (data.kind === PROFILE_KIND) {
    checkWrapperKeys(data, ['kind', 'version', 'profile'], 'Profile file', errors);
    version = checkVersion(data.version, 'Profile file', errors);
    if (version !== SINGLE_VERSION) errors.push(`Unsupported profile version: ${String(data.version)}`);
    if (!isPlainObject(data.profile)) errors.push('Profile file: profile must be a JSON object');
    else rawProfiles = [data.profile];
    format = 'single';
  } else if (data.kind === BUNDLE_KIND) {
    // Version is checked before choosing the v2 metadata allowlist.
    const parsedVersion = checkVersion(data.version, 'Profile bundle', errors);
    checkWrapperKeys(data, parsedVersion === 2
      ? ['kind', 'version', 'exportedAt', 'appVersion', 'profiles']
      : ['kind', 'version', 'profiles'], 'Profile bundle', errors);
    version = parsedVersion;
    if (!SUPPORTED_BUNDLE_VERSIONS.includes(version)) errors.push(`Unsupported bundle version: ${String(data.version)}`);
    if (parsedVersion === 2) {
      if (data.exportedAt !== undefined && (typeof data.exportedAt !== 'string' || !SAFE_REF_RE.test(data.exportedAt))) {
        errors.push('Profile bundle: exportedAt is invalid');
      }
      if (data.appVersion !== undefined && (typeof data.appVersion !== 'string' || !SAFE_REF_RE.test(data.appVersion))) {
        errors.push('Profile bundle: appVersion is invalid');
      }
    }
    if (!Array.isArray(data.profiles)) errors.push('Profile bundle: profiles must be an array');
    else {
      if (data.profiles.length > MAX_PROFILES_PER_FILE) errors.push(`Profile bundle contains too many profiles (max ${MAX_PROFILES_PER_FILE})`);
      rawProfiles = data.profiles.slice(0, MAX_PROFILES_PER_FILE);
    }
    format = 'bundle';
  } else if (Object.keys(data).some((key) => PROFILE_FIELDS.includes(key))) {
    // Legacy raw-profile compatibility: accept it only if it passes the same
    // strict field/value validation as a wrapped profile.
    rawProfiles = [data];
    format = 'legacy-raw';
  } else {
    return fail(['Unsupported profile file format']);
  }

  const profiles = [];
  rawProfiles.forEach((raw, index) => {
    const label = format === 'bundle' ? `profiles[${index}]` : 'profile';
    const result = validateProfile(raw, label);
    if (result.ok) profiles.push(result.profile);
    else errors.push(...result.errors);
  });

  if (errors.length) return fail(uniq(errors).slice(0, 25));
  return {
    ok: true,
    errors: [],
    warnings: [],
    format,
    version,
    profiles,
    metadata: {
      exportedAt: data.exportedAt || null,
      appVersion: data.appVersion || null,
    },
  };
}

export function parseProfileFile(text) {
  if (typeof text !== 'string' || !text.trim()) return fail(['Profile file is empty']);
  if (text.length > PROFILE_IMPORT_LIMIT_CHARS) return fail([`Profile file is too large (max ${PROFILE_IMPORT_LIMIT_BYTES} bytes)`]);
  let data;
  try { data = JSON.parse(text); }
  catch { return fail(['Invalid JSON in profile file']); }
  return parseProfileDocument(data);
}

// Build an actionable preview. Existing ids are skipped by default; "copy"
// regenerates every id so a file can always be imported without overwriting.
export function buildImportPlan(parsed, {
  existingProfiles = [],
  knownProviderIds = new Set(),
  mode = 'skip',
} = {}) {
  if (!parsed || !parsed.ok) return { ok: false, entries: [], counts: {}, errors: parsed?.errors || ['Invalid profile file'] };

  const existingIds = new Set(existingProfiles.map((p) => p && p.id).filter(Boolean));
  const seenIds = new Set();
  const entries = parsed.profiles.map((profile, index) => {
    const exists = existingIds.has(profile.id);
    const duplicateInFile = seenIds.has(profile.id);
    seenIds.add(profile.id);
    const missingProvider = !!(profile.provider && !knownProviderIds.has(profile.provider));
    const duplicate = exists || duplicateInFile;

    let action;
    let reason;
    if (mode === 'copy') {
      action = 'copy';
      reason = duplicate ? 'duplicate id — imported as a new copy' : 'new copy with regenerated id';
    } else if (exists) {
      action = 'skip';
      reason = 'profile id already exists';
    } else if (duplicateInFile) {
      action = 'skip';
      reason = 'duplicate id in file';
    } else {
      action = 'import';
      reason = missingProvider ? 'provider reference is missing — imported as a reference only' : 'new profile';
    }

    return { index, profile, action, reason, duplicate, exists, duplicateInFile, missingProvider };
  });

  const counts = {
    total: entries.length,
    import: entries.filter((e) => e.action === 'import').length,
    copy: entries.filter((e) => e.action === 'copy').length,
    skip: entries.filter((e) => e.action === 'skip').length,
    duplicates: entries.filter((e) => e.duplicate).length,
    missingProviders: entries.filter((e) => e.missingProvider).length,
  };
  return { ok: true, mode, entries, counts, errors: [] };
}

export function makeProfileId() {
  return `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// Persist only the planned entries. The caller must have shown the preview and
// obtained explicit confirmation before calling this.
export function executeImportPlan(plan, { storage, makeId = makeProfileId } = {}) {
  if (!plan || !plan.ok) return { ok: false, saved: [], error: 'Invalid import plan' };
  if (!storage || typeof storage.saveProfile !== 'function') return { ok: false, saved: [], error: 'Missing profile storage' };
  const saved = [];
  for (const entry of plan.entries) {
    if (entry.action === 'skip') continue;
    const profile = entry.action === 'copy'
      ? { ...entry.profile, id: makeId() }
      : { ...entry.profile };
    try {
      saved.push(storage.saveProfile(profile));
    } catch (error) {
      return { ok: false, saved, error: String(error?.message || error) };
    }
  }
  return { ok: true, saved, skipped: plan.counts.skip };
}

function pickProfileFields(profile) {
  const out = {};
  if (!isPlainObject(profile)) return out;
  for (const field of PROFILE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(profile, field)) out[field] = profile[field];
  }
  return out;
}

export function buildSingleExport(profile) {
  return { kind: PROFILE_KIND, version: SINGLE_VERSION, profile: pickProfileFields(profile) };
}

export function buildBundleExport(profiles) {
  return {
    kind: BUNDLE_KIND,
    version: BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    appVersion: APP_VERSION,
    profiles: (Array.isArray(profiles) ? profiles : []).map(pickProfileFields),
  };
}
