// Gateway Restoration (Phase 5) — restores only the four existing safe gateway
// settings. The Phase 2/3 gateway shape remains the only schema; this module
// rechecks each value immediately before a localStorage write and uses an
// explicit key allowlist. It never reads or writes gw_key_<providerId> or any
// other credential-bearing entry.

import { captureLocalStorageValues, restoreLocalStorageValues } from './localStorageSnapshot.js';

export const CUSTOM_FORMAT_KEY = 'gw_custom_format';
export const GATEWAY_PREFIXES = Object.freeze({
  baseUrl: 'gw_baseurl_',
  model: 'gw_model_',
  paid: 'gw_paid_',
});
export const GATEWAY_ENTRY_FIELDS = Object.freeze(['provider', 'baseUrl', 'model', 'paid']);

const SAFE_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/ @()\[\]-]{0,199}$/;
const CONTROL_OR_MARKUP_RE = /[\u0000-\u001F<>\\]/;
const EXECUTABLE_SCHEME_RE = /^(javascript|data|file|blob):/i;
const SECRET_FIELD_RE = /(api[_-]?key|key|token|secret|password|passwd|credential|authorization|auth|session)/i;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function isGatewayWriteKey(key) {
  if (typeof key !== 'string') return false;
  if (key === CUSTOM_FORMAT_KEY) return true;
  if (key.startsWith(GATEWAY_PREFIXES.baseUrl)) return SAFE_PROVIDER_RE.test(key.slice(GATEWAY_PREFIXES.baseUrl.length));
  if (key.startsWith(GATEWAY_PREFIXES.model)) return SAFE_PROVIDER_RE.test(key.slice(GATEWAY_PREFIXES.model.length));
  if (key.startsWith(GATEWAY_PREFIXES.paid)) return SAFE_PROVIDER_RE.test(key.slice(GATEWAY_PREFIXES.paid.length));
  return false;
}

export function gatewayKeysForProvider(providerId) {
  if (!SAFE_PROVIDER_RE.test(providerId || '')) return [];
  return [
    `${GATEWAY_PREFIXES.baseUrl}${providerId}`,
    `${GATEWAY_PREFIXES.model}${providerId}`,
    `${GATEWAY_PREFIXES.paid}${providerId}`,
  ];
}

function safeText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= max && !CONTROL_OR_MARKUP_RE.test(text) ? text : null;
}

function safeProvider(value) {
  const text = safeText(value, 120);
  return text && SAFE_PROVIDER_RE.test(text) ? text : null;
}

function safeModel(value) {
  const text = safeText(value, 200);
  return text && SAFE_MODEL_RE.test(text) ? text : null;
}

function safeUrl(value) {
  const text = safeText(value, 2000);
  if (!text || EXECUTABLE_SCHEME_RE.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null;
  if (url.username || url.password) return null;
  for (const name of url.searchParams.keys()) {
    if (SECRET_FIELD_RE.test(name)) return null;
  }
  return url.href;
}

// Mirrors Storage.normalizeCustomFormat and Phase 2 collectGatewaySettings.
// Returns null when there is nothing valid to restore and undefined when the
// value is present but unsupported (so callers can report it without writing).
export function normalizeGatewayFormat(value) {
  if (value === null || value === undefined || value === '') return null;
  const text = safeText(value, 40);
  if (!text) return undefined;
  const lower = text.toLowerCase();
  if (lower === 'openai' || lower === 'openai-compatible') return 'openai';
  if (lower === 'anthropic') return 'anthropic';
  return undefined;
}

export function validateGatewayEntry(raw, label = 'Gateway setting') {
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, errors: [`${label} must be an object`], entry: null };
  for (const key of Object.keys(raw)) {
    if (!GATEWAY_ENTRY_FIELDS.includes(key)) errors.push(`${label}: unsupported field ${key}`);
  }
  const provider = safeProvider(raw.provider);
  if (!provider) errors.push(`${label}: provider reference is invalid`);
  const entry = { provider };
  if (raw.baseUrl !== undefined && raw.baseUrl !== null && raw.baseUrl !== '') {
    const baseUrl = safeUrl(raw.baseUrl);
    if (!baseUrl) errors.push(`${label}: base URL is unsafe or invalid`);
    else entry.baseUrl = baseUrl;
  }
  if (raw.model !== undefined && raw.model !== null && raw.model !== '') {
    const model = safeModel(raw.model);
    if (!model) errors.push(`${label}: model reference is invalid`);
    else entry.model = model;
  }
  if (raw.paid !== undefined && raw.paid !== null) {
    if (typeof raw.paid !== 'boolean') errors.push(`${label}: paid value must be true or false`);
    else entry.paid = raw.paid;
  }
  return errors.length ? { ok: false, errors, entry: null } : { ok: true, errors: [], entry };
}

function toSet(value) {
  const out = new Set();
  if (value instanceof Set) {
    for (const item of value) if (typeof item === 'string' && item) out.add(item);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item) out.add(item);
      else if (isPlainObject(item) && typeof item.provider === 'string' && item.provider) out.add(item.provider);
      else if (isPlainObject(item) && typeof item.id === 'string' && item.id) out.add(item.id);
    }
  }
  return out;
}

/**
 * Build an allowlisted write plan. `resolveProvider(originalId, context)` must
 * return { ok, targetId, reason }. Gateway settings are never restored over an
 * existing provider's settings, and unresolved references are skipped.
 */
export function buildGatewayRestorePlan({
  gateway = null,
  resolveProvider = () => ({ ok: false, reason: 'Provider resolver unavailable' }),
  existingGatewayProviderIds = new Set(),
  existingCustomFormat = null,
  mode = 'skip',
} = {}) {
  const plan = {
    ok: true,
    mode,
    customFormat: null,
    entries: [],
    writes: [],
    skipped: [],
    errors: [],
    warnings: [],
  };
  if (!isPlainObject(gateway)) return plan;

  const requestedFormat = normalizeGatewayFormat(gateway.customFormat);
  if (requestedFormat === undefined) {
    plan.errors.push('Gateway format is unsupported');
  } else if (requestedFormat && !existingCustomFormat) {
    plan.customFormat = requestedFormat;
    plan.writes.push({ key: CUSTOM_FORMAT_KEY, value: requestedFormat });
  }

  const existingGatewayIds = toSet(existingGatewayProviderIds);
  const entries = Array.isArray(gateway.providers) ? gateway.providers : [];
  entries.forEach((raw, index) => {
    const label = `Gateway setting ${index}`;
    const validated = validateGatewayEntry(raw, label);
    if (!validated.ok) {
      plan.errors.push(...validated.errors);
      return;
    }
    const entry = validated.entry;
    const resolved = resolveProvider(entry.provider, { mode, allowExisting: false });
    if (!resolved || !resolved.ok) {
      plan.skipped.push({ provider: entry.provider, reason: resolved?.reason || 'Provider reference could not be resolved' });
      return;
    }
    const targetId = resolved.targetId;
    if (existingGatewayIds.has(targetId)) {
      plan.skipped.push({ provider: entry.provider, targetId, reason: 'Existing gateway setting preserved' });
      return;
    }
    const writes = [];
    if (entry.baseUrl !== undefined) writes.push({ key: `${GATEWAY_PREFIXES.baseUrl}${targetId}`, value: entry.baseUrl });
    if (entry.model !== undefined) writes.push({ key: `${GATEWAY_PREFIXES.model}${targetId}`, value: entry.model });
    if (entry.paid !== undefined) writes.push({ key: `${GATEWAY_PREFIXES.paid}${targetId}`, value: entry.paid ? '1' : '0' });
    if (!writes.length) {
      plan.skipped.push({ provider: entry.provider, targetId, reason: 'No safe gateway values to restore' });
      return;
    }
    for (const write of writes) {
      if (!isGatewayWriteKey(write.key)) {
        plan.errors.push('Gateway write key refused by allowlist');
        return;
      }
    }
    plan.entries.push({ originalProvider: entry.provider, provider: targetId, writes });
    plan.writes.push(...writes);
  });

  plan.ok = plan.errors.length === 0;
  return plan;
}

function storageIsUsable(storage) {
  return !!storage && typeof storage.getItem === 'function'
    && typeof storage.setItem === 'function' && typeof storage.removeItem === 'function';
}

function assertValues(storage, writes) {
  for (const { key, value } of writes) {
    if (storage.getItem(key) !== String(value)) throw new Error(`Gateway value did not verify for ${key}`);
  }
}

/** Execute a gateway plan with all-or-nothing restoration of its own keys. */
export function executeGatewayRestore(plan, { storage } = {}) {
  const result = {
    ok: false,
    verified: false,
    restoredFromSnapshot: false,
    writes: [],
    errors: [],
  };
  if (!storageIsUsable(storage)) {
    result.errors.push('Missing localStorage adapter');
    return result;
  }
  if (!plan || !plan.ok) {
    result.errors.push('Invalid gateway restore plan');
    return result;
  }
  const writes = Array.isArray(plan.writes) ? plan.writes : [];
  const captured = captureLocalStorageValues(writes.map((write) => write.key), storage);
  result.errors.push(...captured.errors);
  if (captured.errors.length) return result;

  try {
    for (const { key, value } of writes) {
      if (!isGatewayWriteKey(key)) throw new Error('Gateway write key refused by allowlist');
      const written = storage.setItem(key, String(value));
      if (written === false) throw new Error(`Gateway write failed for ${key}`);
    }
    assertValues(storage, writes);
    result.ok = true;
    result.verified = true;
    result.writes = writes.map((write) => ({ key: write.key }));
    return result;
  } catch (error) {
    const restored = restoreLocalStorageValues(captured.snapshot, storage);
    result.errors.push(`Gateway restore failed: ${error?.message || error}`);
    result.errors.push(...restored.errors);
    result.restoredFromSnapshot = restored.ok;
    result.verified = false;
    return result;
  }
}
