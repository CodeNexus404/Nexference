// Workspace Import Recovery Journal (Phase 6) — durable, strictly validated
// evidence for interrupted workspace imports. This module is deliberately pure:
// it never imports providers, writes gateway/profile values, applies profiles,
// or touches credentials. It only persists bounded, non-sensitive transaction
// metadata under one explicit localStorage key.

export const RECOVERY_JOURNAL_KEY = 'nx_workspace_recovery_v1';
export const INVALID_RECOVERY_KEY_PREFIX = 'nx_workspace_recovery_invalid_v1_';
export const RECOVERY_SCHEMA_VERSION = 1;

export const RECOVERY_STATES = Object.freeze([
  'prepared',
  'providers-importing',
  'providers-completed',
  'gateway-restoring',
  'gateway-restored',
  'profiles-restoring',
  'profiles-restored',
  'completed',
  'rollback-required',
  'rolling-back',
  'rolled-back',
  'recovery-required',
  'failed',
]);
export const TERMINAL_RECOVERY_STATES = Object.freeze(['completed', 'rolled-back']);
export const NON_TERMINAL_RECOVERY_STATES = Object.freeze(
  RECOVERY_STATES.filter((state) => !TERMINAL_RECOVERY_STATES.includes(state)),
);

export const RECOVERY_LIMITS = Object.freeze({
  journalBytes: 64 * 1024,
  entryBytes: 24 * 1024,
  entries: 12,
  errorCodes: 10,
  mappings: 700,
  snapshotKeys: 1000,
  valueChars: 20000,
  textChars: 1000,
  depth: 10,
});

const TRANSITIONS = Object.freeze({
  prepared: ['providers-importing', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'providers-importing': ['providers-completed', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'providers-completed': ['gateway-restoring', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'gateway-restoring': ['gateway-restored', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'gateway-restored': ['profiles-restoring', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'profiles-restoring': ['profiles-restored', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'profiles-restored': ['completed', 'recovery-required', 'rollback-required', 'rolling-back', 'failed'],
  'rollback-required': ['rolling-back', 'recovery-required', 'failed'],
  'rolling-back': ['rolled-back', 'rollback-required', 'recovery-required', 'failed'],
  'recovery-required': ['rolling-back', 'rollback-required', 'failed'],
  failed: ['rollback-required', 'rolling-back'],
  completed: [],
  'rolled-back': [],
});

const PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const PROFILE_ID_RE = /^p_[A-Za-z0-9_-]{1,64}$/;
const TRANSACTION_RE = /^wr_[0-9a-z]{8,32}$/;
const TOKEN_RE = /^wrb_[0-9a-z]{8,32}$/;
const TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{0,63}$/;
const CONTROL_OR_MARKUP_RE = /[\u0000-\u001F<>\\]/;
const CREDENTIAL_VALUE_RE = /(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}|tr_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{8,})/i;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]{6,}/i;

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const TOP_LEVEL_KEYS = new Set([
  'schemaVersion', 'transactionId', 'createdAt', 'updatedAt', 'mode', 'stage',
  'lastCompletedStage', 'providerImport', 'gateway', 'profiles', 'backend',
  'recoveryStatus', 'recoveryToken',
]);
const PROVIDER_IMPORT_KEYS = new Set(['status', 'outcome', 'idMappings', 'errorCodes', 'note']);
const RESTORE_KEYS = new Set(['status', 'snapshot', 'outcome', 'errorCodes']);
const BACKEND_KEYS = new Set(['status', 'errorCodes', 'note', 'outcome']);
const BACKEND_OUTCOME_KEYS = new Set(['customProviders', 'adoptedProviders', 'skipped', 'failed', 'verified']);
const GATEWAY_OUTCOME_KEYS = new Set(['restored', 'skipped', 'invalid', 'verified', 'rollbackStatus']);
const PROFILE_OUTCOME_KEYS = new Set(['restored', 'skipped', 'invalid', 'verified', 'rollbackStatus']);
const COUNT_KEYS = new Set(['customProviders', 'adoptedProviders', 'customModels', 'adoptedModels', 'total', 'totalModels', 'skipped', 'failed']);
const SNAPSHOT_ENTRY_KEYS = new Set(['key', 'present', 'value']);
const PROVIDER_STATUSES = new Set(['pending', 'not-attempted', 'importing', 'completed', 'failed']);
const GATEWAY_STATUSES = new Set(['pending', 'not-attempted', 'restoring', 'restored', 'no-op', 'failed', 'restored-from-snapshot']);
const PROFILE_STATUSES = new Set(['pending', 'not-attempted', 'restoring', 'saved', 'no-op', 'failed', 'saved-from-snapshot']);
const BACKEND_STATUSES = new Set(['pending', 'not-attempted', 'manual-required', 'removing', 'removed', 'partial', 'failed']);
const RECOVERY_STATUSES = new Set(['none', 'recovery-required', 'rolling-back', 'rolled-back', 'failed', 'completed']);
const ROLLBACK_STATUSES = new Set(['pending', 'restored', 'failed', 'missing-snapshot', 'not-attempted']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const issue = (errors, code, path) => errors.push({ code, path });

function byteLength(text) {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
  return String(text).length;
}

function expectObject(value, path, errors) {
  if (!isPlainObject(value)) { issue(errors, 'INVALID_STRUCTURE', path); return false; }
  return true;
}

function checkDepth(value, path, depth, errors) {
  if (depth > RECOVERY_LIMITS.depth) { issue(errors, 'MAX_DEPTH_EXCEEDED', path); return; }
  if (Array.isArray(value)) {
    if (value.length > RECOVERY_LIMITS.snapshotKeys) issue(errors, 'TOO_MANY_ITEMS', path);
    for (const [index, item] of value.entries()) checkDepth(item, `${path}[${index}]`, depth + 1, errors);
    return;
  }
  if (!isPlainObject(value)) return;
  const keys = Object.keys(value);
  if (keys.length > RECOVERY_LIMITS.snapshotKeys) issue(errors, 'TOO_MANY_FIELDS', path);
  for (const key of keys) checkDepth(value[key], `${path}.${key}`, depth + 1, errors);
}

function expectKeys(value, allowed, path, errors) {
  if (!expectObject(value, path, errors)) return false;
  let ok = true;
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) { issue(errors, 'PROTOTYPE_POLLUTION', `${path}.${key}`); ok = false; }
    else if (!allowed.has(key)) { issue(errors, 'UNEXPECTED_FIELD', `${path}.${key}`); ok = false; }
  }
  return ok;
}

function readText(value, path, errors, { max = RECOVERY_LIMITS.textChars, required = true, pattern = null } = {}) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || !value || value.length > max || CONTROL_OR_MARKUP_RE.test(value)) {
    issue(errors, 'INVALID_TEXT', path);
    return null;
  }
  if (CREDENTIAL_VALUE_RE.test(value) || BEARER_RE.test(value)) {
    issue(errors, 'SECRET_VALUE_DETECTED', path);
    return null;
  }
  if (pattern && !pattern.test(value)) { issue(errors, 'INVALID_TEXT', path); return null; }
  return value;
}

function readTimestamp(value, path, errors) {
  if (typeof value !== 'string' || !TIMESTAMP_RE.test(value) || Number.isNaN(Date.parse(value))) {
    issue(errors, 'INVALID_TIMESTAMP', path);
    return null;
  }
  return value;
}

function readEnum(value, allowed, path, errors) {
  if (typeof value !== 'string' || !allowed.has(value)) { issue(errors, 'INVALID_STATUS', path); return null; }
  return value;
}

function readBoolean(value, path, errors) {
  if (typeof value !== 'boolean') { issue(errors, 'INVALID_BOOLEAN', path); return null; }
  return value;
}

function readCount(value, path, errors) {
  if (!Number.isInteger(value) || value < 0 || value > 1000000) { issue(errors, 'INVALID_COUNT', path); return null; }
  return value;
}

function readCounts(raw, path, errors) {
  if (!expectKeys(raw, COUNT_KEYS, path, errors)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) out[key] = readCount(value, `${path}.${key}`, errors);
  return out;
}

function defaultBackendOutcome() {
  return { customProviders: 0, adoptedProviders: 0, skipped: 0, failed: 0, verified: false };
}

function readBackendOutcome(raw, path, errors) {
  // Older journals predate this field. Treat a missing outcome as neutral
  // evidence rather than invalidating otherwise valid recovery records.
  if (raw === undefined) return defaultBackendOutcome();
  if (!expectKeys(raw, BACKEND_OUTCOME_KEYS, path, errors)) return defaultBackendOutcome();
  return {
    customProviders: readCount(raw.customProviders, `${path}.customProviders`, errors),
    adoptedProviders: readCount(raw.adoptedProviders, `${path}.adoptedProviders`, errors),
    skipped: readCount(raw.skipped, `${path}.skipped`, errors),
    failed: readCount(raw.failed, `${path}.failed`, errors),
    verified: readBoolean(raw.verified, `${path}.verified`, errors),
  };
}

export function safeErrorCodes(values) {
  const out = [];
  for (const entry of Array.isArray(values) ? values : []) {
    const code = typeof entry === 'string' ? entry : entry?.code;
    if (typeof code !== 'string' || !ERROR_CODE_RE.test(code)) continue;
    if (!out.includes(code)) out.push(code);
    if (out.length >= RECOVERY_LIMITS.errorCodes) break;
  }
  return out;
}

function readErrorCodes(raw, path, errors) {
  if (!Array.isArray(raw)) { issue(errors, 'INVALID_STRUCTURE', path); return []; }
  if (raw.length > RECOVERY_LIMITS.errorCodes) issue(errors, 'TOO_MANY_ERROR_CODES', path);
  const out = [];
  for (const [index, code] of raw.entries()) {
    if (typeof code !== 'string' || !ERROR_CODE_RE.test(code)) issue(errors, 'INVALID_ERROR_CODE', `${path}[${index}]`);
    else if (!out.includes(code)) out.push(code);
  }
  return out.slice(0, RECOVERY_LIMITS.errorCodes);
}

function readMappings(raw, path, errors) {
  if (!expectObject(raw, path, errors)) return { customProviders: {}, adoptedProviders: {} };
  for (const key of Object.keys(raw)) {
    if (key !== 'customProviders' && key !== 'adoptedProviders') issue(errors, 'UNEXPECTED_FIELD', `${path}.${key}`);
  }
  const out = { customProviders: {}, adoptedProviders: {} };
  let total = 0;
  for (const category of ['customProviders', 'adoptedProviders']) {
    const source = raw[category];
    if (source === undefined) continue;
    if (!expectObject(source, `${path}.${category}`, errors)) continue;
    for (const [from, to] of Object.entries(source)) {
      total++;
      if (total > RECOVERY_LIMITS.mappings) { issue(errors, 'TOO_MANY_MAPPINGS', path); break; }
      if (!PROVIDER_RE.test(from) || typeof to !== 'string' || !PROVIDER_RE.test(to)) {
        issue(errors, 'INVALID_PROVIDER_MAPPING', `${path}.${category}.${from}`);
        continue;
      }
      out[category][from] = to;
    }
  }
  return out;
}

export function isRecoverySnapshotKey(key) {
  if (typeof key !== 'string' || !key || key.length > 240) return false;
  if (key === 'gw_custom_format') return true;
  const prefixes = ['gw_baseurl_', 'gw_model_', 'gw_paid_'];
  for (const prefix of prefixes) {
    if (key.startsWith(prefix) && PROVIDER_RE.test(key.slice(prefix.length))) return true;
  }
  if (key === 'nx_profiles') return true;
  if (key.startsWith('nx_profile_') && PROFILE_ID_RE.test(key.slice('nx_profile_'.length))) return true;
  return false;
}

export function validateSnapshotPayload(raw, path = 'snapshot') {
  const errors = [];
  const payload = Array.isArray(raw) ? raw.slice(0, RECOVERY_LIMITS.snapshotKeys) : [];
  if (!Array.isArray(raw)) { issue(errors, 'INVALID_STRUCTURE', path); return { ok: false, errors, snapshot: {}, keys: [], payload }; }
  if (raw.length > RECOVERY_LIMITS.snapshotKeys) issue(errors, 'TOO_MANY_SNAPSHOT_KEYS', path);
  const snapshot = {};
  const keys = [];
  const seen = new Set();
  raw.slice(0, RECOVERY_LIMITS.snapshotKeys).forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!expectKeys(entry, SNAPSHOT_ENTRY_KEYS, entryPath, errors)) return;
    if (!isRecoverySnapshotKey(entry.key)) { issue(errors, 'UNSAFE_SNAPSHOT_KEY', `${entryPath}.key`); return; }
    if (seen.has(entry.key)) { issue(errors, 'DUPLICATE_SNAPSHOT_KEY', `${entryPath}.key`); return; }
    seen.add(entry.key);
    keys.push(entry.key);
    if (typeof entry.present !== 'boolean') { issue(errors, 'INVALID_BOOLEAN', `${entryPath}.present`); return; }
    if (entry.present) {
      const value = readText(entry.value, `${entryPath}.value`, errors, { max: RECOVERY_LIMITS.valueChars });
      if (value === null) return;
      snapshot[entry.key] = value;
    } else {
      if (entry.value !== undefined) issue(errors, 'UNEXPECTED_FIELD', `${entryPath}.value`);
      snapshot[entry.key] = null;
    }
  });
  return { ok: errors.length === 0, errors, snapshot, keys, payload };
}

export function encodeRecoverySnapshot(snapshot) {
  const payload = [];
  for (const [key, value] of Object.entries(isPlainObject(snapshot) ? snapshot : {})) {
    if (value === null || value === undefined) payload.push({ key, present: false });
    else payload.push({ key, present: true, value: String(value) });
  }
  return validateSnapshotPayload(payload);
}

export function decodeRecoverySnapshot(payload, path = 'snapshot') {
  const validated = validateSnapshotPayload(payload, path);
  if (!validated.ok) return { ok: false, errors: validated.errors, snapshot: {}, keys: [] };
  return { ok: true, errors: [], snapshot: validated.snapshot, keys: validated.keys };
}

function readSnapshot(raw, path, errors) {
  const validated = validateSnapshotPayload(raw, path);
  errors.push(...validated.errors);
  return { payload: Array.isArray(raw) ? raw.slice(0, RECOVERY_LIMITS.snapshotKeys) : [], keys: validated.keys };
}

function readRestoreOutcome(raw, path, errors, allowedKeys) {
  if (!expectKeys(raw, allowedKeys, path, errors)) return null;
  const out = {};
  for (const key of Object.keys(raw)) {
    if (key === 'verified') out[key] = readBoolean(raw[key], `${path}.${key}`, errors);
    else if (key === 'rollbackStatus') out[key] = readEnum(raw[key], ROLLBACK_STATUSES, `${path}.${key}`, errors);
    else out[key] = readCount(raw[key], `${path}.${key}`, errors);
  }
  return out;
}

export function validateRecoveryEntry(raw) {
  const errors = [];
  checkDepth(raw, 'entry', 0, errors);
  if (!expectKeys(raw, TOP_LEVEL_KEYS, 'entry', errors)) return { ok: false, errors: errors.map(({ code, path }) => ({ code, path })), entry: null };
  if (raw.schemaVersion !== RECOVERY_SCHEMA_VERSION) issue(errors, 'UNSUPPORTED_VERSION', 'entry.schemaVersion');

  const transactionId = readText(raw.transactionId, 'entry.transactionId', errors, { pattern: TRANSACTION_RE });
  const createdAt = readTimestamp(raw.createdAt, 'entry.createdAt', errors);
  const updatedAt = readTimestamp(raw.updatedAt, 'entry.updatedAt', errors);
  const mode = readEnum(raw.mode, new Set(['skip', 'copy']), 'entry.mode', errors);
  const stage = readEnum(raw.stage, new Set(RECOVERY_STATES), 'entry.stage', errors);
  const lastCompletedStage = readEnum(raw.lastCompletedStage, new Set(RECOVERY_STATES), 'entry.lastCompletedStage', errors);
  const recoveryStatus = readEnum(raw.recoveryStatus, RECOVERY_STATUSES, 'entry.recoveryStatus', errors);
  let recoveryToken;
  if (raw.recoveryToken !== undefined) recoveryToken = readText(raw.recoveryToken, 'entry.recoveryToken', errors, { pattern: TOKEN_RE });

  if (!expectKeys(raw.providerImport, PROVIDER_IMPORT_KEYS, 'entry.providerImport', errors)) return { ok: false, errors: errors.map(({ code, path }) => ({ code, path })), entry: null };
  const providerStatus = readEnum(raw.providerImport.status, PROVIDER_STATUSES, 'entry.providerImport.status', errors);
  const providerOutcome = readCounts(raw.providerImport.outcome, 'entry.providerImport.outcome', errors);
  const providerMappings = readMappings(raw.providerImport.idMappings, 'entry.providerImport.idMappings', errors);
  const providerCodes = readErrorCodes(raw.providerImport.errorCodes, 'entry.providerImport.errorCodes', errors);
  const providerNote = readText(raw.providerImport.note, 'entry.providerImport.note', errors, { required: false });

  const readRestore = (name, allowedStatuses, outcomeKeys) => {
    const section = raw[name];
    if (!expectKeys(section, RESTORE_KEYS, `entry.${name}`, errors)) return null;
    const status = readEnum(section.status, allowedStatuses, `entry.${name}.status`, errors);
    const snapshot = readSnapshot(section.snapshot, `entry.${name}.snapshot`, errors);
    const outcome = readRestoreOutcome(section.outcome, `entry.${name}.outcome`, errors, outcomeKeys);
    const codes = readErrorCodes(section.errorCodes, `entry.${name}.errorCodes`, errors);
    return { status, snapshot: snapshot.payload, snapshotKeys: snapshot.keys, outcome, errorCodes: codes };
  };
  const gateway = readRestore('gateway', GATEWAY_STATUSES, GATEWAY_OUTCOME_KEYS);
  const profiles = readRestore('profiles', PROFILE_STATUSES, PROFILE_OUTCOME_KEYS);

  if (!expectKeys(raw.backend, BACKEND_KEYS, 'entry.backend', errors)) return { ok: false, errors: errors.map(({ code, path }) => ({ code, path })), entry: null };
  const backendStatus = readEnum(raw.backend.status, BACKEND_STATUSES, 'entry.backend.status', errors);
  const backendCodes = readErrorCodes(raw.backend.errorCodes, 'entry.backend.errorCodes', errors);
  const backendNote = readText(raw.backend.note, 'entry.backend.note', errors, { required: false, max: 400 });
  const backendOutcome = readBackendOutcome(raw.backend.outcome, 'entry.backend.outcome', errors);

  if (errors.length) return { ok: false, errors: errors.map(({ code, path }) => ({ code, path })), entry: null };

  const entry = {
    schemaVersion: RECOVERY_SCHEMA_VERSION,
    transactionId,
    createdAt,
    updatedAt,
    mode,
    stage,
    lastCompletedStage,
    providerImport: {
      status: providerStatus,
      outcome: providerOutcome,
      idMappings: providerMappings,
      errorCodes: providerCodes,
    },
    gateway: {
      status: gateway.status,
      snapshot: gateway.snapshot,
      outcome: gateway.outcome,
      errorCodes: gateway.errorCodes,
    },
    profiles: {
      status: profiles.status,
      snapshot: profiles.snapshot,
      outcome: profiles.outcome,
      errorCodes: profiles.errorCodes,
    },
    backend: { status: backendStatus, errorCodes: backendCodes, outcome: backendOutcome },
    recoveryStatus,
  };
  if (providerNote !== undefined) entry.providerImport.note = providerNote;
  if (backendNote !== undefined) entry.backend.note = backendNote;
  if (recoveryToken !== undefined) entry.recoveryToken = recoveryToken;
  if (byteLength(JSON.stringify(entry)) > RECOVERY_LIMITS.entryBytes) {
    return { ok: false, errors: [{ code: 'ENTRY_TOO_LARGE', path: 'entry' }], entry: null };
  }
  return { ok: true, errors: [], entry };
}

export function validateRecoveryJournal(raw) {
  const errors = [];
  if (typeof raw !== 'string') return { ok: false, entries: [], invalidCount: 0, errors: [{ code: 'INVALID_JOURNAL', path: 'journal' }], raw };
  if (byteLength(raw) > RECOVERY_LIMITS.journalBytes) return { ok: false, entries: [], invalidCount: 0, errors: [{ code: 'JOURNAL_TOO_LARGE', path: 'journal' }], raw };
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { return { ok: false, entries: [], invalidCount: 0, errors: [{ code: 'MALFORMED_JOURNAL', path: 'journal' }], raw }; }
  if (!expectKeys(parsed, new Set(['schemaVersion', 'entries']), 'journal', errors)) {
    return { ok: false, entries: [], invalidCount: 0, errors: errors.map(({ code, path }) => ({ code, path })), raw };
  }
  if (parsed.schemaVersion !== RECOVERY_SCHEMA_VERSION) {
    return { ok: false, entries: [], invalidCount: 0, errors: [{ code: 'UNSUPPORTED_VERSION', path: 'journal.schemaVersion' }], raw };
  }
  if (!Array.isArray(parsed.entries) || parsed.entries.length > RECOVERY_LIMITS.entries) {
    return { ok: false, entries: [], invalidCount: 0, errors: [{ code: 'INVALID_ENTRIES', path: 'journal.entries' }], raw };
  }
  const entries = [];
  let invalidCount = 0;
  parsed.entries.forEach((entry, index) => {
    const validated = validateRecoveryEntry(entry);
    if (validated.ok) entries.push(validated.entry);
    else {
      invalidCount++;
      for (const problem of validated.errors.slice(0, 4)) errors.push({ code: problem.code, path: `journal.entries[${index}].${problem.path}` });
    }
  });
  return { ok: invalidCount === 0, entries, invalidCount, errors, raw };
}

export function loadRecoveryJournal(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return { ok: false, entries: [], errors: [{ code: 'JOURNAL_STORAGE_UNAVAILABLE', path: 'journal' }], raw: null };
  }
  let raw;
  try { raw = storage.getItem(RECOVERY_JOURNAL_KEY); }
  catch { return { ok: false, entries: [], errors: [{ code: 'JOURNAL_READ_FAILED', path: 'journal' }], raw: null }; }
  if (raw === null || raw === undefined) return { ok: true, entries: [], errors: [], raw: null };
  return validateRecoveryJournal(raw);
}

export function saveRecoveryJournal(entries, storage) {
  if (!storage || typeof storage.setItem !== 'function' || typeof storage.getItem !== 'function') {
    return { ok: false, errors: [{ code: 'JOURNAL_STORAGE_UNAVAILABLE', path: 'journal' }] };
  }
  if (!Array.isArray(entries) || entries.length > RECOVERY_LIMITS.entries) {
    return { ok: false, errors: [{ code: 'INVALID_ENTRIES', path: 'journal.entries' }] };
  }
  const clean = [];
  for (const [index, entry] of entries.entries()) {
    const validated = validateRecoveryEntry(entry);
    if (!validated.ok) return { ok: false, errors: validated.errors.map((problem) => ({ code: problem.code, path: `journal.entries[${index}].${problem.path}` })) };
    clean.push(validated.entry);
  }
  const text = JSON.stringify({ schemaVersion: RECOVERY_SCHEMA_VERSION, entries: clean });
  if (byteLength(text) > RECOVERY_LIMITS.journalBytes) return { ok: false, errors: [{ code: 'JOURNAL_TOO_LARGE', path: 'journal' }] };
  try {
    const written = storage.setItem(RECOVERY_JOURNAL_KEY, text);
    if (written === false) return { ok: false, errors: [{ code: 'JOURNAL_WRITE_FAILED', path: 'journal' }] };
    if (storage.getItem(RECOVERY_JOURNAL_KEY) !== text) return { ok: false, errors: [{ code: 'JOURNAL_VERIFICATION_FAILED', path: 'journal' }] };
  } catch {
    return { ok: false, errors: [{ code: 'JOURNAL_WRITE_FAILED', path: 'journal' }] };
  }
  return { ok: true, errors: [], entries: clean };
}

/**
 * Preserve an unusable journal under a separate key and clear the active key so
 * a new import can start with a valid journal. This never discards the raw
 * value: it is copied first and the active journal is removed only after the
 * copy has been written back and verified. Valid journals are left untouched.
 */
export function quarantineInvalidRecoveryJournal(storage, { now = Date.now() } = {}) {
  if (!storage || typeof storage.getItem !== 'function' || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
    return { ok: false, errors: [{ code: 'JOURNAL_STORAGE_UNAVAILABLE', path: 'journal' }] };
  }
  let raw;
  try { raw = storage.getItem(RECOVERY_JOURNAL_KEY); }
  catch { return { ok: false, errors: [{ code: 'JOURNAL_READ_FAILED', path: 'journal' }] }; }
  if (raw === null || raw === undefined) return { ok: false, errors: [{ code: 'JOURNAL_ABSENT', path: 'journal' }] };
  if (typeof raw !== 'string') return { ok: false, errors: [{ code: 'INVALID_JOURNAL', path: 'journal' }] };

  const validated = validateRecoveryJournal(raw);
  if (validated.ok) return { ok: false, errors: [{ code: 'JOURNAL_VALID', path: 'journal' }] };
  // An oversized value cannot be preserved inside the bounded quarantine keys.
  if (validated.errors.some((error) => error.code === 'JOURNAL_TOO_LARGE')) {
    return { ok: false, errors: validated.errors };
  }
  if (byteLength(raw) > RECOVERY_LIMITS.journalBytes) {
    return { ok: false, errors: [{ code: 'JOURNAL_TOO_LARGE', path: 'journal' }] };
  }

  let quarantineKey;
  for (let attempt = 0; attempt < 100; attempt++) {
    const stamp = (Number(now) || Date.now()).toString(36);
    const suffix = attempt ? `-${attempt}` : '';
    const candidate = `${INVALID_RECOVERY_KEY_PREFIX}${stamp}${suffix}`.slice(0, 80);
    try {
      if (storage.getItem(candidate) === null) { quarantineKey = candidate; break; }
    } catch { return { ok: false, errors: [{ code: 'JOURNAL_READ_FAILED', path: 'journal.quarantine' }] }; }
  }
  if (!quarantineKey) return { ok: false, errors: [{ code: 'QUARANTINE_KEY_COLLISION', path: 'journal.quarantine' }] };

  try {
    storage.setItem(quarantineKey, raw);
    if (storage.getItem(quarantineKey) !== raw) {
      return { ok: false, errors: [{ code: 'JOURNAL_QUARANTINE_VERIFICATION_FAILED', path: 'journal.quarantine' }] };
    }
    storage.removeItem(RECOVERY_JOURNAL_KEY);
    if (storage.getItem(RECOVERY_JOURNAL_KEY) !== null) {
      return { ok: false, errors: [{ code: 'JOURNAL_QUARANTINE_CLEAR_FAILED', path: 'journal' }] };
    }
  } catch {
    return { ok: false, errors: [{ code: 'JOURNAL_QUARANTINE_WRITE_FAILED', path: 'journal.quarantine' }] };
  }

  return { ok: true, quarantineKey, errors: validated.errors.slice(0, 10) };
}

export function makeTransactionId(now = Date.now(), random = Math.random()) {
  const stamp = now.toString(36);
  const noise = Math.floor(random * 0xffffffff).toString(36).padStart(7, '0').slice(0, 12);
  return `wr_${stamp}${noise}`.slice(0, 32);
}

export function makeRecoveryToken(now = Date.now(), random = Math.random()) {
  const stamp = now.toString(36);
  const noise = Math.floor(random * 0xffffffff).toString(36).padStart(7, '0').slice(0, 12);
  return `wrb_${stamp}${noise}`.slice(0, 32);
}

export function isTerminalState(state) {
  return TERMINAL_RECOVERY_STATES.includes(state);
}

export function canTransition(from, to) {
  return from === to || (TRANSITIONS[from] || []).includes(to);
}

export function assertTransition(from, to) {
  if (canTransition(from, to)) return { ok: true, errors: [] };
  return { ok: false, errors: [{ code: 'INVALID_TRANSITION', path: `stage:${from}->${to}` }] };
}

export function createRecoveryEntry({ mode = 'skip', transactionId = makeTransactionId(), now = new Date() } = {}) {
  const timestamp = now instanceof Date && !Number.isNaN(now.getTime()) ? now.toISOString() : new Date().toISOString();
  return {
    schemaVersion: RECOVERY_SCHEMA_VERSION,
    transactionId,
    createdAt: timestamp,
    updatedAt: timestamp,
    mode: mode === 'copy' ? 'copy' : 'skip',
    stage: 'prepared',
    lastCompletedStage: 'prepared',
    providerImport: {
      status: 'pending',
      outcome: { customProviders: 0, adoptedProviders: 0, skipped: 0, failed: 0 },
      idMappings: { customProviders: {}, adoptedProviders: {} },
      errorCodes: [],
      note: 'Backend provider stores are a separate persistence boundary',
    },
    gateway: {
      status: 'pending',
      snapshot: [],
      outcome: { restored: 0, skipped: 0, invalid: 0, verified: false, rollbackStatus: 'pending' },
      errorCodes: [],
    },
    profiles: {
      status: 'pending',
      snapshot: [],
      outcome: { restored: 0, skipped: 0, invalid: 0, verified: false, rollbackStatus: 'pending' },
      errorCodes: [],
    },
    backend: {
      status: 'not-attempted',
      errorCodes: [],
      note: 'Explicit removal requires matching transaction markers on every provider record',
      outcome: defaultBackendOutcome(),
    },
    recoveryStatus: 'none',
  };
}

export function appendRecoveryEntry(entry, storage) {
  const validated = validateRecoveryEntry(entry);
  if (!validated.ok) return { ok: false, errors: validated.errors };
  const loaded = loadRecoveryJournal(storage);
  if (!loaded.ok) return { ok: false, errors: loaded.errors };
  if (loaded.entries.some((item) => item.transactionId === validated.entry.transactionId)) {
    return { ok: false, errors: [{ code: 'DUPLICATE_TRANSACTION', path: 'transactionId' }] };
  }
  const entries = [...loaded.entries, validated.entry];
  const saved = saveRecoveryJournal(entries, storage);
  return saved.ok ? { ok: true, errors: [], entry: validated.entry } : saved;
}

export function updateRecoveryEntry(storage, transactionId, updater, { expectedToken, allowSameStage = true } = {}) {
  if (typeof updater !== 'function') return { ok: false, errors: [{ code: 'INVALID_UPDATER', path: 'journal' }] };
  const loaded = loadRecoveryJournal(storage);
  if (!loaded.ok) return { ok: false, errors: loaded.errors };
  const index = loaded.entries.findIndex((entry) => entry.transactionId === transactionId);
  if (index === -1) return { ok: false, errors: [{ code: 'TRANSACTION_NOT_FOUND', path: 'transactionId' }] };
  const current = loaded.entries[index];
  if (expectedToken !== undefined && current.recoveryToken !== expectedToken) {
    return { ok: false, errors: [{ code: 'RECOVERY_TOKEN_MISMATCH', path: 'recoveryToken' }] };
  }
  let proposed;
  try { proposed = updater({ ...current }); }
  catch { return { ok: false, errors: [{ code: 'INVALID_UPDATE', path: 'entry' }] }; }
  if (!isPlainObject(proposed)) return { ok: false, errors: [{ code: 'INVALID_UPDATE', path: 'entry' }] };
  proposed.updatedAt = new Date().toISOString();
  const validated = validateRecoveryEntry(proposed);
  if (!validated.ok) return { ok: false, errors: validated.errors };
  if (!allowSameStage || validated.entry.stage !== current.stage) {
    const transition = assertTransition(current.stage, validated.entry.stage);
    if (!transition.ok) return { ok: false, errors: transition.errors };
  }
  const entries = [...loaded.entries];
  entries[index] = validated.entry;
  const saved = saveRecoveryJournal(entries, storage);
  return saved.ok ? { ok: true, errors: [], entry: validated.entry } : saved;
}

export function removeRecoveryEntry(transactionId, storage) {
  const loaded = loadRecoveryJournal(storage);
  if (!loaded.ok) return { ok: false, errors: loaded.errors };
  const entries = loaded.entries.filter((entry) => entry.transactionId !== transactionId);
  if (entries.length === loaded.entries.length) return { ok: false, errors: [{ code: 'TRANSACTION_NOT_FOUND', path: 'transactionId' }] };
  return saveRecoveryJournal(entries, storage);
}

export function createRunJournal(storage, { rawStorage = storage, mode = 'skip' } = {}) {
  const entry = createRecoveryEntry({ mode });
  const transactionId = entry.transactionId;
  let begun = false;
  let lastEntry = entry;

  const update = (mutate, options) => {
    if (!begun) return { ok: false, errors: [{ code: 'JOURNAL_NOT_STARTED', path: 'transactionId' }] };
    const result = updateRecoveryEntry(storage, transactionId, mutate, options);
    if (result.ok) lastEntry = result.entry;
    return result;
  };

  return {
    transactionId,
    entry: () => lastEntry,
    begin() {
      const result = appendRecoveryEntry(entry, storage);
      begun = result.ok;
      if (begun) lastEntry = result.entry;
      return result;
    },
    stage(stage, patch = {}) {
      return update((current) => {
        const next = { ...current, ...patch, stage };
        if (stage === 'providers-importing' && !patch.providerImport) {
          next.providerImport = { ...current.providerImport, status: 'importing' };
        }
        return next;
      });
    },
    providerImport({ result, errorCodes = [] } = {}) {
      const ok = result?.ok === true;
      return update((current) => {
        const imported = isPlainObject(result?.imported) ? result.imported : {};
        const skipped = isPlainObject(result?.skipped) ? result.skipped : {};
        const failed = isPlainObject(result?.failed) ? result.failed : {};
        return {
          ...current,
          stage: ok ? 'providers-completed' : 'failed',
          lastCompletedStage: ok ? 'providers-completed' : current.lastCompletedStage,
          recoveryStatus: ok ? 'none' : 'recovery-required',
          providerImport: {
            ...current.providerImport,
            status: ok ? 'completed' : 'failed',
            outcome: {
              customProviders: Number(imported.customProviders) || 0,
              adoptedProviders: Number(imported.adoptedProviders) || 0,
              skipped: Number(skipped.total) || 0,
              failed: Number(failed.total) || 0,
            },
            idMappings: isPlainObject(result?.idMappings) ? result.idMappings : current.providerImport.idMappings,
            errorCodes: safeErrorCodes(errorCodes.length ? errorCodes : result?.errors),
          },
        };
      });
    },
    snapshotGateway({ keys = [] } = {}) {
      if (!rawStorage || typeof rawStorage.getItem !== 'function') {
        return { ok: false, errors: [{ code: 'SNAPSHOT_STORAGE_UNAVAILABLE', path: 'gateway.snapshot' }] };
      }
      const snapshot = {};
      for (const key of Array.from(new Set(keys))) {
        if (!isRecoverySnapshotKey(key)) return { ok: false, errors: [{ code: 'UNSAFE_SNAPSHOT_KEY', path: `gateway.snapshot.${key}` }] };
        try { snapshot[key] = rawStorage.getItem(key); }
        catch { return { ok: false, errors: [{ code: 'SNAPSHOT_READ_FAILED', path: 'gateway.snapshot' }] }; }
      }
      const encoded = encodeRecoverySnapshot(snapshot);
      if (!encoded.ok) return { ok: false, errors: encoded.errors };
      return update((current) => ({ ...current, gateway: { ...current.gateway, snapshot: encoded.payload } }));
    },
    gatewayOutcome({ plan, executed } = {}) {
      const ok = executed?.ok === true;
      return update((current) => ({
        ...current,
        stage: 'gateway-restored',
        lastCompletedStage: 'gateway-restored',
        gateway: {
          ...current.gateway,
          status: ok
            ? (plan?.writes?.length ? 'restored' : 'no-op')
            : (executed?.restoredFromSnapshot ? 'restored-from-snapshot' : 'failed'),
          outcome: {
            restored: Number(executed?.writes?.length) || 0,
            skipped: Number(plan?.skipped?.length) || 0,
            invalid: Number(plan?.errors?.length) || 0,
            verified: executed?.verified === true,
            rollbackStatus: ok ? 'pending' : (executed?.restoredFromSnapshot ? 'restored' : 'failed'),
          },
          errorCodes: safeErrorCodes(executed?.errors),
        },
      }));
    },
    snapshotProfiles({ keys = [] } = {}) {
      if (!rawStorage || typeof rawStorage.getItem !== 'function') {
        return { ok: false, errors: [{ code: 'SNAPSHOT_STORAGE_UNAVAILABLE', path: 'profiles.snapshot' }] };
      }
      const snapshot = {};
      for (const key of Array.from(new Set(keys))) {
        if (!isRecoverySnapshotKey(key)) return { ok: false, errors: [{ code: 'UNSAFE_SNAPSHOT_KEY', path: `profiles.snapshot.${key}` }] };
        try { snapshot[key] = rawStorage.getItem(key); }
        catch { return { ok: false, errors: [{ code: 'SNAPSHOT_READ_FAILED', path: 'profiles.snapshot' }] }; }
      }
      const encoded = encodeRecoverySnapshot(snapshot);
      if (!encoded.ok) return { ok: false, errors: encoded.errors };
      return update((current) => ({ ...current, profiles: { ...current.profiles, snapshot: encoded.payload } }));
    },
    profileOutcome({ plan, executed } = {}) {
      const ok = executed?.ok === true;
      return update((current) => ({
        ...current,
        stage: 'profiles-restored',
        lastCompletedStage: 'profiles-restored',
        recoveryStatus: ok ? 'none' : 'recovery-required',
        profiles: {
          ...current.profiles,
          status: ok
            ? (plan?.entries?.length ? 'saved' : 'no-op')
            : (executed?.restoredFromSnapshot ? 'saved-from-snapshot' : 'failed'),
          outcome: {
            restored: Number(executed?.saved?.length) || 0,
            skipped: Number(plan?.skipped?.length) || 0,
            invalid: Number(plan?.errors?.length) || 0,
            verified: executed?.verified === true,
            rollbackStatus: ok ? 'pending' : (executed?.restoredFromSnapshot ? 'restored' : 'failed'),
          },
          errorCodes: safeErrorCodes(executed?.errors),
        },
      }));
    },
    finish({ ok = false, errors = [] } = {}) {
      return update((current) => {
        if (ok) {
          return {
            ...current,
            stage: 'completed',
            lastCompletedStage: 'completed',
            recoveryStatus: 'completed',
            backend: { ...current.backend, status: 'manual-required' },
          };
        }
        return {
          ...current,
          stage: 'failed',
          recoveryStatus: 'recovery-required',
          providerImport: {
            ...current.providerImport,
            errorCodes: safeErrorCodes([...current.providerImport.errorCodes, ...errors]).slice(0, RECOVERY_LIMITS.errorCodes),
          },
          backend: { ...current.backend, status: 'manual-required' },
        };
      });
    },
    fail(errorCodes = []) {
      return update((current) => ({
        ...current,
        stage: 'failed',
        recoveryStatus: 'recovery-required',
        providerImport: {
          ...current.providerImport,
          errorCodes: safeErrorCodes([...current.providerImport.errorCodes, ...errorCodes]).slice(0, RECOVERY_LIMITS.errorCodes),
        },
        backend: { ...current.backend, status: 'manual-required' },
      }));
    },
  };
}
