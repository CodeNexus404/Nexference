// Workspace Import (Phase 3) — pure validation, sanitization, conflict
// detection and preview planning for Phase 2 workspace backups. This module is
// deliberately side-effect free: it never reads/writes localStorage, files, the
// network, the backend, the Claude configuration pipeline, or any provider
// store. Callers pass in the untrusted file text and a plain snapshot of the
// current workspace; the returned plan is the only output.
//
// Imported files are treated as hostile even though Phase 2 exports are
// sanitized. Every object is checked against an explicit allowlist, secret-shaped
// fields are rejected at every nesting level, and plans contain only safe,
// reconstructed copies — never the caller's raw object graph.

import { WORKSPACE_BACKUP_KIND, WORKSPACE_SCHEMA_VERSION } from './workspaceExport.js';
import { validateProfile } from './profilePortability.js';

export const WORKSPACE_IMPORT_LIMIT_BYTES = 10 * 1024 * 1024;
export const WORKSPACE_IMPORT_LIMIT_CHARS = 10_000_000;
export const MAX_IMPORT_DEPTH = 16;

// Mirrors the committed Phase 2 export limits.
export const MAX_CUSTOM_PROVIDERS = 200;
export const MAX_ADOPTED_PROVIDERS = 500;
export const MAX_MODELS_PER_PROVIDER = 5000;
export const MAX_GATEWAY_PROVIDERS = 700;
export const MAX_PROFILES = 200;

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_FIELD_RE = /(api[_-]?key|key|token|secret|password|passwd|credential|authorization|auth|session)/i;
const FORBIDDEN_KEY_RE = /(^|[_-])(settings[_-]?json|claude[_-]?settings|raw[_-]?settings|claude[_-]?backup|settings[_-]?backup|execution[_-]?history|cookies?|sessions?|runtime[_-]?state|temporary[_-]?state)([_-]|$)/i;
const SAFE_PROVIDER_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
// Model ids from discovery may contain spaces, parentheses and context suffixes.
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/ @()\[\]-]{0,199}$/;
const SAFE_PROFILE_ID_RE = /^p_[A-Za-z0-9_-]{1,64}$/;
const CONTROL_OR_MARKUP_RE = /[\u0000-\u001F<>\\]/;
const EXECUTABLE_SCHEME_RE = /^(javascript|data|file|blob):/i;
// Safe image data URLs are accepted only in a provider's logo.url field.
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:svg\+xml|png|x-icon|ico|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_URL = 700000;
const LOGO_MODES = new Set(['website', 'file', 'initials']);
const LOGO_MODE_ALIASES = {
  website: 'website', url: 'website', favicon: 'website', 'fetch-from-url': 'website',
  file: 'file', upload: 'file', 'upload-file': 'file',
  initials: 'initials', generated: 'initials', auto: 'initials',
};
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/i;
const PROXY_TOKEN_RE = /\b(?:proxy[_-]?token|proxy[_-]?authorization|auth[_-]?token|access[_-]?token|refresh[_-]?token)\b\s*[:=]\s*[^\s,;]+/i;
const CREDENTIAL_VALUE_RE = /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}|tr_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{8,})\b/;
const ENV_ASSIGNMENT_RE = /\b[A-Z][A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*\s*=\s*\S+/i;
const ABSOLUTE_PATH_RE = /(^|[\s"'(])\/(?:Users|home|private|tmp|var|etc|opt|mnt|Volumes)\/|(^|[\s"'(])[A-Za-z]:[\\/]|\\\\/;
const COOKIE_VALUE_RE = /\b(?:Set-Cookie|JSESSIONID|PHPSESSID|session[_-]?id)\b\s*[:=]/i;

const ROOT_FIELDS = ['format', 'schemaVersion', 'exportedAt', 'appVersion', 'workspace', 'security', 'summary'];
const WORKSPACE_FIELDS = ['customProviders', 'adoptedProviders', 'gateway', 'profiles'];
const SECURITY_FIELDS = ['sensitiveDataIncluded', 'note'];
const SUMMARY_FIELDS = ['customProviders', 'adoptedProviders', 'customModels', 'adoptedModels', 'gatewaySettings', 'profiles', 'excludedRecords', 'exclusions'];
const CUSTOM_PROVIDER_FIELDS = [
  'id', 'name', 'origin', 'registryType', 'sub', 'website', 'baseUrl', 'logo', 'description', 'format',
  'lifecycle', 'status', 'integration', 'connection', 'modelSupportStatus', 'provenance',
  'createdAt', 'updatedAt', 'hasCustomUrl', 'claudeCode', 'models', 'modelCount',
];
const ADOPTED_PROVIDER_FIELDS = [
  'id', 'name', 'slug', 'origin', 'ecosystemId', 'status', 'lifecycle', 'adoptedAt', 'updatedAt',
  'discoveredAt', 'website', 'documentationUrl', 'logo', 'source', 'capabilities', 'access', 'integration',
  'compatibilityNote', 'provenance', 'models', 'modelCount',
];
const LOGO_FIELDS = ['mode', 'url', 'source', 'status'];
const MODEL_FIELDS = ['id', 'name', 'source', 'api', 'accessType', 'availability', 'contextLength', 'pricing'];
const CUSTOM_MODEL_FIELDS = [...MODEL_FIELDS, 'supportsToolCalling', 'supportsImageGeneration'];
const PRICING_FIELDS = ['input', 'output'];
const GATEWAY_FIELDS = ['customFormat', 'providers', 'settingsCount'];
const GATEWAY_ENTRY_FIELDS = ['provider', 'baseUrl', 'model', 'paid'];
const CUSTOM_PROVENANCE_FIELDS = ['source', 'createdAt', 'updatedAt'];
const ADOPTED_SOURCE_FIELDS = ['type', 'name', 'url', 'confidence'];
const ADOPTED_CAPABILITY_FIELDS = ['openaiCompatible', 'anthropicCompatible', 'customBaseUrl', 'modelDiscovery'];
const ADOPTED_ACCESS_FIELDS = ['type', 'pricingStatus'];
const ADOPTED_INTEGRATION_FIELDS = ['level', 'adapterType', 'status', 'baseUrl', 'format'];
const ADOPTED_PROVENANCE_FIELDS = ['ecosystemRecordId', 'discoveredAt', 'adoptedVia'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function utf8ByteLength(text) {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp <= 0x7f) bytes += 1;
    else if (cp <= 0x7ff) bytes += 2;
    else if (cp <= 0xffff) bytes += 3;
    else bytes += 4;
  }
  return bytes;
}

function issue(code, message, path) {
  return { code, message, path: path || 'root' };
}

function addIssue(list, code, message, path) {
  const entry = issue(code, message, path);
  const key = `${entry.code}|${entry.path}|${entry.message}`;
  if (!list.some((item) => `${item.code}|${item.path}|${item.message}` === key)) list.push(entry);
}

function safePathKey(key) {
  return typeof key === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,119}$/.test(key)
    ? key
    : '[unsafe-key]';
}

function joinPath(path, key) {
  return `${path || 'root'}.${safePathKey(key)}`;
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

function credentialBearingUrl(value) {
  if (!value.includes('://')) return false;
  try {
    const url = new URL(value);
    if (url.username || url.password) return true;
    for (const name of url.searchParams.keys()) {
      if (SECRET_FIELD_RE.test(name)) return true;
    }
    return false;
  } catch {
    // A string containing :// that is not a valid URL cannot carry URL credentials.
    return false;
  }
}

function isSafeLogoDataUrl(value) {
  return typeof value === 'string'
    && value.length <= MAX_LOGO_URL
    && SAFE_DATA_IMAGE_RE.test(value);
}

// Walk the entire untrusted document before allowlist validation. This catches
// hostile content even if a future allowlist accidentally exposes a new field.
function scanDocument(value, errors, path = 'root', depth = 1) {
  if (depth > MAX_IMPORT_DEPTH) {
    addIssue(errors, 'MAX_DEPTH_EXCEEDED', 'Document nesting is too deep', path);
    return;
  }
  if (typeof value === 'string') {
    if (BEARER_RE.test(value) || PROXY_TOKEN_RE.test(value) || CREDENTIAL_VALUE_RE.test(value) || ENV_ASSIGNMENT_RE.test(value)) {
      addIssue(errors, 'SECRET_FIELD_DETECTED', 'Credential-shaped value detected', path);
    }
    if (EXECUTABLE_SCHEME_RE.test(value)) {
      const portableLogoData = path.endsWith('.logo.url') && isSafeLogoDataUrl(value);
      if (!portableLogoData) addIssue(errors, 'UNSAFE_URL', 'Executable or non-network URL detected', path);
    }
    if (credentialBearingUrl(value)) {
      addIssue(errors, 'UNSAFE_URL', 'Credential-bearing URL detected', path);
    }
    if (ABSOLUTE_PATH_RE.test(value) || COOKIE_VALUE_RE.test(value)) {
      addIssue(errors, 'FORBIDDEN_CONTENT', 'Path or session content detected', path);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanDocument(item, errors, `${path}[${index}]`, depth + 1));
    return;
  }
  if (!isPlainObject(value)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Unsupported value type', path);
    return;
  }
  for (const key of Object.keys(value)) {
    const childPath = joinPath(path, key);
    if (DANGEROUS_KEYS.has(key)) {
      addIssue(errors, 'PROTOTYPE_POLLUTION', 'Prototype-pollution key rejected', childPath);
    } else if (SECRET_FIELD_RE.test(key)) {
      addIssue(errors, 'SECRET_FIELD_DETECTED', 'Secret-shaped field rejected', childPath);
    } else if (FORBIDDEN_KEY_RE.test(key)) {
      addIssue(errors, 'FORBIDDEN_CONTENT', 'Raw settings, session or runtime state rejected', childPath);
    }
    scanDocument(value[key], errors, childPath, depth + 1);
  }
}

function checkKeys(value, allowed, path, errors) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) addIssue(errors, 'UNEXPECTED_FIELD', 'Unexpected field rejected', joinPath(path, key));
  }
}

function readText(value, path, errors, { max, required = false, code = 'INVALID_STRUCTURE', message = 'Text value is invalid' } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) addIssue(errors, code, message, path);
    return null;
  }
  if (typeof value !== 'string') {
    addIssue(errors, code, message, path);
    return null;
  }
  const text = value.trim();
  if (!text) {
    if (required) addIssue(errors, code, message, path);
    return null;
  }
  if (text.length > max || CONTROL_OR_MARKUP_RE.test(text)) {
    addIssue(errors, code, message, path);
    return null;
  }
  return text;
}

function readBool(value, path, errors, code = 'INVALID_STRUCTURE') {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean') {
    addIssue(errors, code, 'Boolean value is invalid', path);
    return null;
  }
  return value;
}

function readCount(value, path, errors, code = 'INVALID_STRUCTURE') {
  if (value === undefined || value === null) return null;
  if (!Number.isInteger(value) || value < 0) {
    addIssue(errors, code, 'Non-negative integer expected', path);
    return null;
  }
  return value;
}

function readNumber(value, path, errors) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Finite number expected', path);
    return null;
  }
  return value;
}

function readTimestamp(value, path, errors, code = 'INVALID_STRUCTURE') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 40) {
    addIssue(errors, code, 'Timestamp is invalid', path);
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    addIssue(errors, code, 'Timestamp is invalid', path);
    return null;
  }
  return new Date(ms).toISOString();
}

function readUrl(value, path, errors, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) addIssue(errors, 'UNSAFE_URL', 'URL is required', path);
    return null;
  }
  if (typeof value !== 'string' || value.length > 2000 || CONTROL_OR_MARKUP_RE.test(value)) {
    addIssue(errors, 'UNSAFE_URL', 'URL is invalid', path);
    return null;
  }
  let url;
  try { url = new URL(value); } catch {
    addIssue(errors, 'UNSAFE_URL', 'URL is invalid', path);
    return null;
  }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    addIssue(errors, 'UNSAFE_URL', 'URL is not a safe http(s) URL', path);
    return null;
  }
  for (const name of url.searchParams.keys()) {
    if (SECRET_FIELD_RE.test(name)) {
      addIssue(errors, 'UNSAFE_URL', 'Credential-bearing URL rejected', path);
      return null;
    }
  }
  return url.href;
}

function readLogoUrl(value, path, errors) {
  // Safe image data URLs are the only non-network values allowed in a backup,
  // and only here so an uploaded provider logo survives a workspace import.
  if (isSafeLogoDataUrl(value)) return value;
  return readUrl(value, path, errors);
}

function validateLogo(raw, path, errors) {
  const fallback = { mode: 'website', url: null, source: 'website', status: 'none' };
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'string') {
    const url = readLogoUrl(raw, `${path}.url`, errors);
    return { mode: 'website', url: url || null, source: 'website', status: url ? 'resolved' : 'none' };
  }
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Logo setting must be an object', path);
    return fallback;
  }
  checkKeys(raw, LOGO_FIELDS, path, errors);

  const hasExplicitMode = raw.mode !== undefined && raw.mode !== null && raw.mode !== '';
  let mode = 'website';
  if (hasExplicitMode) {
    const value = readText(raw.mode, `${path}.mode`, errors, {
      max: 40,
      required: true,
      code: 'INVALID_LOGO_SETTING',
      message: 'Logo setting is unsupported',
    });
    const normalized = value ? LOGO_MODE_ALIASES[value.toLowerCase()] : null;
    if (!normalized || !LOGO_MODES.has(normalized)) {
      addIssue(errors, 'INVALID_LOGO_SETTING', 'Logo setting is unsupported', `${path}.mode`);
      mode = 'website';
    } else {
      mode = normalized;
    }
  }

  const url = readLogoUrl(raw.url, `${path}.url`, errors);
  const explicitSource = readText(raw.source, `${path}.source`, errors, { max: 40 });
  const portableSource = explicitSource && !['keep', 'current'].includes(explicitSource.toLowerCase()) ? explicitSource : null;
  const source = portableSource || (mode === 'file' ? 'upload' : mode === 'initials' ? 'generated' : 'website');
  if (!hasExplicitMode) {
    const sourceLower = source.toLowerCase();
    if (sourceLower === 'upload') mode = 'file';
    else if (sourceLower === 'generated' || sourceLower === 'fallback') mode = 'initials';
  }
  const explicitStatus = readText(raw.status, `${path}.status`, errors, { max: 40 });
  const status = explicitStatus || (url ? 'resolved' : mode === 'initials' ? 'available' : 'none');
  return { mode, url: url || null, source, status };
}

function readRef(value, path, errors, { model = false, required = false, code } = {}) {
  const fallbackCode = model ? 'INVALID_MODEL_REFERENCE' : 'INVALID_PROVIDER_ID';
  const text = readText(value, path, errors, {
    max: model ? 200 : 120,
    required,
    code: code || fallbackCode,
    message: model ? 'Model reference is invalid' : 'Provider reference is invalid',
  });
  if (!text) return null;
  if (!(model ? SAFE_MODEL_RE : SAFE_PROVIDER_RE).test(text)) {
    addIssue(errors, code || fallbackCode, model ? 'Model reference is invalid' : 'Provider reference is invalid', path);
    return null;
  }
  return text;
}

function readArray(value, path, errors, max, code = 'INVALID_STRUCTURE') {
  if (value === undefined || value === null) {
    addIssue(errors, code, 'Array is required', path);
    return [];
  }
  if (!Array.isArray(value)) {
    addIssue(errors, code, 'Array expected', path);
    return [];
  }
  if (value.length > max) {
    addIssue(errors, 'RECORD_COUNT_EXCEEDED', 'Record count exceeds the supported limit', path);
    return value.slice(0, max);
  }
  return value;
}

function validatePricing(raw, path, errors, stats) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Pricing must be an object', path);
    stats.invalid++;
    return null;
  }
  checkKeys(raw, PRICING_FIELDS, path, errors);
  const out = {};
  for (const field of PRICING_FIELDS) {
    const value = readNumber(raw[field], joinPath(path, field), errors);
    if (value !== null) out[field] = value;
  }
  return Object.keys(out).length ? out : null;
}

function validateModel(raw, path, errors, stats, { custom }) {
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Model record must be an object', path);
    stats.invalid++;
    return null;
  }
  checkKeys(raw, custom ? CUSTOM_MODEL_FIELDS : MODEL_FIELDS, path, errors);
  const id = readRef(raw.id, joinPath(path, 'id'), errors, { model: true, required: true });
  const name = readText(raw.name, joinPath(path, 'name'), errors, { max: 200 });
  if (!id) {
    stats.invalid++;
    return null;
  }
  const out = { id, name: name || id };
  for (const [field, max] of [['source', 120], ['api', 60], ['accessType', 60], ['availability', 60]]) {
    const value = readText(raw[field], joinPath(path, field), errors, { max });
    if (value) out[field] = value;
  }
  const contextLength = readCount(raw.contextLength, joinPath(path, 'contextLength'), errors);
  if (contextLength !== null) out.contextLength = contextLength;
  const pricing = validatePricing(raw.pricing, joinPath(path, 'pricing'), errors, stats);
  if (pricing) out.pricing = pricing;
  if (custom) {
    for (const field of ['supportsToolCalling', 'supportsImageGeneration']) {
      const value = readBool(raw[field], joinPath(path, field), errors);
      if (value !== null) out[field] = value;
    }
  }
  return out;
}

function validateModels(raw, path, errors, warnings, stats, { custom }) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Model list must be an array', path);
    stats.invalid++;
    return [];
  }
  if (raw.length > MAX_MODELS_PER_PROVIDER) {
    addIssue(errors, 'RECORD_COUNT_EXCEEDED', 'Model count exceeds the supported limit', path);
  }
  const models = [];
  const seen = new Set();
  raw.slice(0, MAX_MODELS_PER_PROVIDER).forEach((item, index) => {
    const model = validateModel(item, `${path}[${index}]`, errors, stats, { custom });
    if (!model) return;
    if (seen.has(model.id)) {
      addIssue(warnings, 'DUPLICATE_MODEL', 'Duplicate model id omitted', `${path}[${index}].id`);
      return;
    }
    seen.add(model.id);
    models.push(model);
  });
  return models;
}

function validateNested(raw, path, allowed, readers, errors) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Nested metadata must be an object', path);
    return null;
  }
  checkKeys(raw, allowed, path, errors);
  const out = {};
  for (const [field, reader] of Object.entries(readers)) {
    const value = reader(raw[field], joinPath(path, field), errors);
    if (value !== null && value !== undefined) out[field] = value;
  }
  return Object.keys(out).length ? out : null;
}

const textReader = (max) => (value, path, errors) => readText(value, path, errors, { max });
const boolReader = () => (value, path, errors) => readBool(value, path, errors);
const urlReader = () => (value, path, errors) => readUrl(value, path, errors);
const timestampReader = () => (value, path, errors) => readTimestamp(value, path, errors);

function validateCustomProvider(raw, index, errors, warnings, stats) {
  const path = `workspace.customProviders[${index}]`;
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Custom provider record must be an object', path);
    stats.invalid++;
    return null;
  }
  checkKeys(raw, CUSTOM_PROVIDER_FIELDS, path, errors);
  const id = readRef(raw.id, `${path}.id`, errors, { required: true });
  const name = readText(raw.name, `${path}.name`, errors, {
    max: 100,
    required: true,
    code: 'UNSAFE_TEXT',
    message: 'Provider name is invalid',
  });
  if (!id || !name) {
    stats.invalid++;
    return null;
  }
  const out = { id, name };
  for (const [field, max] of [['origin', 40], ['registryType', 40], ['sub', 120], ['description', 2000], ['format', 40], ['lifecycle', 60], ['status', 60], ['integration', 60], ['connection', 60], ['modelSupportStatus', 60]]) {
    const value = readText(raw[field], `${path}.${field}`, errors, { max });
    if (value) out[field] = value;
  }
  for (const field of ['website', 'baseUrl']) {
    const value = readUrl(raw[field], `${path}.${field}`, errors);
    if (value) out[field] = value;
  }
  out.logo = validateLogo(raw.logo, `${path}.logo`, errors);
  const provenance = validateNested(raw.provenance, `${path}.provenance`, CUSTOM_PROVENANCE_FIELDS, {
    source: textReader(80),
    createdAt: timestampReader(),
    updatedAt: timestampReader(),
  }, errors);
  if (provenance) out.provenance = provenance;
  for (const field of ['createdAt', 'updatedAt']) {
    const value = readTimestamp(raw[field], `${path}.${field}`, errors);
    if (value) out[field] = value;
  }
  for (const field of ['hasCustomUrl', 'claudeCode']) {
    const value = readBool(raw[field], `${path}.${field}`, errors);
    if (value !== null) out[field] = value;
  }
  const models = validateModels(raw.models, `${path}.models`, errors, warnings, stats, { custom: true });
  if (raw.models !== undefined && raw.models !== null) {
    out.models = models;
    out.modelCount = models.length;
  } else {
    const count = readCount(raw.modelCount, `${path}.modelCount`, errors);
    if (count !== null) out.modelCount = count;
  }
  return out;
}

function validateAdoptedProvider(raw, index, errors, warnings, stats) {
  const path = `workspace.adoptedProviders[${index}]`;
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Adopted provider record must be an object', path);
    stats.invalid++;
    return null;
  }
  checkKeys(raw, ADOPTED_PROVIDER_FIELDS, path, errors);
  const id = readRef(raw.id, `${path}.id`, errors, { required: true });
  const name = readText(raw.name, `${path}.name`, errors, {
    max: 100,
    required: true,
    code: 'UNSAFE_TEXT',
    message: 'Provider name is invalid',
  });
  if (!id || !name) {
    stats.invalid++;
    return null;
  }
  const out = { id, name };
  for (const [field, max] of [['slug', 120], ['origin', 120], ['ecosystemId', 160], ['status', 120], ['lifecycle', 120]]) {
    const value = readText(raw[field], `${path}.${field}`, errors, { max });
    if (value) out[field] = value;
  }
  for (const field of ['adoptedAt', 'updatedAt', 'discoveredAt']) {
    const value = readTimestamp(raw[field], `${path}.${field}`, errors);
    if (value) out[field] = value;
  }
  for (const field of ['website', 'documentationUrl']) {
    const value = readUrl(raw[field], `${path}.${field}`, errors);
    if (value) out[field] = value;
  }
  out.logo = validateLogo(raw.logo, `${path}.logo`, errors);
  const source = validateNested(raw.source, `${path}.source`, ADOPTED_SOURCE_FIELDS, {
    type: textReader(80), name: textReader(120), url: urlReader(), confidence: textReader(60),
  }, errors);
  if (source) out.source = source;
  const capabilities = validateNested(raw.capabilities, `${path}.capabilities`, ADOPTED_CAPABILITY_FIELDS, {
    openaiCompatible: boolReader(), anthropicCompatible: boolReader(),
    customBaseUrl: boolReader(), modelDiscovery: boolReader(),
  }, errors);
  if (capabilities) out.capabilities = capabilities;
  const access = validateNested(raw.access, `${path}.access`, ADOPTED_ACCESS_FIELDS, {
    type: textReader(60), pricingStatus: textReader(60),
  }, errors);
  if (access) out.access = access;
  const integration = validateNested(raw.integration, `${path}.integration`, ADOPTED_INTEGRATION_FIELDS, {
    level: textReader(60), adapterType: textReader(60), status: textReader(60),
    baseUrl: urlReader(), format: textReader(60),
  }, errors);
  if (integration) out.integration = integration;
  const compatibilityNote = readText(raw.compatibilityNote, `${path}.compatibilityNote`, errors, { max: 2000 });
  if (compatibilityNote) out.compatibilityNote = compatibilityNote;
  const provenance = validateNested(raw.provenance, `${path}.provenance`, ADOPTED_PROVENANCE_FIELDS, {
    ecosystemRecordId: textReader(160), discoveredAt: timestampReader(), adoptedVia: textReader(80),
  }, errors);
  if (provenance) out.provenance = provenance;
  const models = validateModels(raw.models, `${path}.models`, errors, warnings, stats, { custom: false });
  if (raw.models !== undefined && raw.models !== null) {
    out.models = models;
    out.modelCount = models.length;
  } else {
    const count = readCount(raw.modelCount, `${path}.modelCount`, errors);
    if (count !== null) out.modelCount = count;
  }
  return out;
}

function validateGateway(raw, errors, stats) {
  const path = 'workspace.gateway';
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Gateway settings must be an object', path);
    stats.invalid++;
    return { customFormat: null, providers: [], settingsCount: 0 };
  }
  checkKeys(raw, GATEWAY_FIELDS, path, errors);
  let customFormat = null;
  if (raw.customFormat !== undefined && raw.customFormat !== null && raw.customFormat !== '') {
    const value = readText(raw.customFormat, `${path}.customFormat`, errors, { max: 40 });
    if (value) {
      const format = value.toLowerCase() === 'openai-compatible' ? 'openai' : value.toLowerCase();
      if (['openai', 'anthropic'].includes(format)) customFormat = format;
      else addIssue(errors, 'INVALID_STRUCTURE', 'Gateway format is unsupported', `${path}.customFormat`);
    }
  }
  const rawProviders = readArray(raw.providers, `${path}.providers`, errors, MAX_GATEWAY_PROVIDERS);
  const providers = [];
  const seen = new Set();
  rawProviders.forEach((item, index) => {
    const entryPath = `${path}.providers[${index}]`;
    if (!isPlainObject(item)) {
      addIssue(errors, 'INVALID_STRUCTURE', 'Gateway setting must be an object', entryPath);
      stats.invalid++;
      return;
    }
    checkKeys(item, GATEWAY_ENTRY_FIELDS, entryPath, errors);
    const provider = readRef(item.provider, `${entryPath}.provider`, errors, { required: true, code: 'INVALID_GATEWAY_REFERENCE' });
    if (!provider) {
      stats.invalid++;
      return;
    }
    if (seen.has(provider)) {
      addIssue(errors, 'DUPLICATE_GATEWAY_SETTING', 'Duplicate gateway provider setting rejected', `${entryPath}.provider`);
      stats.invalid++;
      return;
    }
    seen.add(provider);
    const entry = { provider };
    const baseUrl = readUrl(item.baseUrl, `${entryPath}.baseUrl`, errors);
    if (baseUrl) entry.baseUrl = baseUrl;
    const model = readRef(item.model, `${entryPath}.model`, errors, { model: true });
    if (model) entry.model = model;
    const paid = readBool(item.paid, `${entryPath}.paid`, errors);
    if (paid !== null) entry.paid = paid;
    providers.push(entry);
  });
  const count = readCount(raw.settingsCount, `${path}.settingsCount`, errors);
  return {
    customFormat,
    providers,
    settingsCount: count === null ? providers.length + (customFormat ? 1 : 0) : count,
  };
}

function describeProfileError(error) {
  const text = String(error || '');
  if (text.includes('Dangerous key')) return 'Profile contains a prototype-pollution key';
  if (text.includes('secret-shaped')) return 'Profile contains a secret-shaped field';
  if (text.includes('unknown field')) return 'Profile contains an unexpected field';
  if (text.includes('malformed id')) return 'Profile id is malformed';
  if (text.includes('name is required')) return 'Profile name is invalid';
  if (text.includes('unsupported characters')) return 'Profile reference contains unsupported characters';
  if (text.includes('provider or runtime')) return 'Profile requires a provider or runtime';
  if (text.includes('sourceType must match')) return 'Profile sourceType must match connectionType';
  return 'Profile failed strict validation';
}

function validateProfiles(raw, errors, stats) {
  if (raw === undefined || raw === null) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Profile array is required', 'workspace.profiles');
    return [];
  }
  if (!Array.isArray(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Profile array is required', 'workspace.profiles');
    return [];
  }
  if (raw.length > MAX_PROFILES) {
    addIssue(errors, 'RECORD_COUNT_EXCEEDED', 'Profile count exceeds the supported limit', 'workspace.profiles');
  }
  const profiles = [];
  raw.slice(0, MAX_PROFILES).forEach((item, index) => {
    const path = `workspace.profiles[${index}]`;
    const result = validateProfile(item, path);
    if (!result.ok) {
      for (const detail of result.errors.slice(0, 8)) {
        addIssue(errors, 'INVALID_PROFILE', describeProfileError(detail), path);
      }
      if (isPlainObject(item)) {
        if (item.provider !== undefined && item.provider !== null && item.provider !== '') {
          readRef(item.provider, `${path}.provider`, errors, { code: 'INVALID_PROFILE_REFERENCE' });
        }
        if (item.model !== undefined && item.model !== null && item.model !== '') {
          readRef(item.model, `${path}.model`, errors, { model: true, code: 'INVALID_MODEL_REFERENCE' });
        }
      }
      stats.invalid++;
      return;
    }
    const profile = result.profile;
    if (profile.provider) {
      readRef(profile.provider, `${path}.provider`, errors, {
        required: true, code: 'INVALID_PROFILE_REFERENCE',
      });
    }
    if (profile.model) {
      readRef(profile.model, `${path}.model`, errors, {
        model: true, required: true, code: 'INVALID_MODEL_REFERENCE',
      });
    }
    if (!SAFE_PROFILE_ID_RE.test(profile.id)) {
      addIssue(errors, 'INVALID_PROFILE', 'Profile id is malformed', `${path}.id`);
      stats.invalid++;
      return;
    }
    profiles.push(profile);
  });
  return profiles;
}

function validateSecurity(raw, errors, stats) {
  if (raw === undefined || raw === null) return { sensitiveDataIncluded: false, note: null };
  const path = 'security';
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Security metadata must be an object', path);
    stats.invalid++;
    return { sensitiveDataIncluded: false, note: null };
  }
  checkKeys(raw, SECURITY_FIELDS, path, errors);
  const sensitive = readBool(raw.sensitiveDataIncluded, `${path}.sensitiveDataIncluded`, errors);
  if (sensitive === true) {
    addIssue(errors, 'SECRET_FIELD_DETECTED', 'Backup claims to include sensitive data', `${path}.sensitiveDataIncluded`);
  }
  const note = readText(raw.note, `${path}.note`, errors, { max: 1000 });
  return { sensitiveDataIncluded: sensitive === true, note };
}

function validateSummary(raw, errors, stats) {
  if (raw === undefined || raw === null) return null;
  const path = 'summary';
  if (!isPlainObject(raw)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Summary metadata must be an object', path);
    stats.invalid++;
    return null;
  }
  checkKeys(raw, SUMMARY_FIELDS, path, errors);
  const out = {};
  for (const field of SUMMARY_FIELDS.filter((name) => name !== 'exclusions')) {
    const value = readCount(raw[field], `${path}.${field}`, errors);
    if (value !== null) out[field] = value;
  }
  if (raw.exclusions !== undefined && raw.exclusions !== null) {
    if (!Array.isArray(raw.exclusions)) {
      addIssue(errors, 'INVALID_STRUCTURE', 'Summary exclusions must be an array', `${path}.exclusions`);
    } else {
      if (raw.exclusions.length > 20) {
        addIssue(errors, 'RECORD_COUNT_EXCEEDED', 'Too many summary exclusions', `${path}.exclusions`);
      }
      out.exclusions = raw.exclusions.slice(0, 20)
        .map((item, index) => readText(item, `${path}.exclusions[${index}]`, errors, { max: 500 }))
        .filter(Boolean);
    }
  }
  return out;
}

function validateProviderIds(providers, category, path, errors, seenAll) {
  const seen = new Set();
  providers.forEach((provider, index) => {
    if (seen.has(provider.id)) {
      addIssue(errors, 'DUPLICATE_PROVIDER', 'Duplicate provider id within the backup', `${path}[${index}].id`);
    }
    seen.add(provider.id);
    if (seenAll.has(provider.id)) {
      addIssue(errors, 'CROSS_CATEGORY_COLLISION', 'Provider id collides across categories', `${path}[${index}].id`);
    }
  });
  for (const id of seen) seenAll.set(id, category);
}

/**
 * Validate and sanitize an already-parsed workspace backup object.
 * Returns reconstructed safe data; the input object is never modified.
 */
export function validateWorkspaceBackup(document, options = {}) {
  const errors = [];
  const warnings = [];
  const stats = { invalid: 0 };
  if (!isPlainObject(document)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Backup root must be a JSON object', 'root');
    return { ok: false, errors, warnings, document: null, metadata: null, schemaVersion: null, counts: { invalid: 1, excluded: 1 } };
  }

  scanDocument(document, errors);
  checkKeys(document, ROOT_FIELDS, 'root', errors);

  if (document.format !== WORKSPACE_BACKUP_KIND) {
    addIssue(errors, 'INVALID_FORMAT', 'Unsupported backup format', 'format');
  }
  if (document.schemaVersion !== WORKSPACE_SCHEMA_VERSION) {
    addIssue(errors, 'UNSUPPORTED_SCHEMA', 'Unsupported backup schema version', 'schemaVersion');
  }

  const metadata = {
    format: document.format === WORKSPACE_BACKUP_KIND ? WORKSPACE_BACKUP_KIND : null,
    schemaVersion: Number.isInteger(document.schemaVersion) ? document.schemaVersion : null,
    exportedAt: null,
    appVersion: null,
  };
  metadata.exportedAt = readTimestamp(document.exportedAt, 'exportedAt', errors, {
    code: document.exportedAt === undefined || document.exportedAt === null ? 'MISSING_METADATA' : 'INVALID_STRUCTURE',
  });
  metadata.appVersion = readText(document.appVersion, 'appVersion', errors, {
    max: 60,
    required: true,
    code: document.appVersion === undefined || document.appVersion === null ? 'MISSING_METADATA' : 'INVALID_STRUCTURE',
  });

  const security = validateSecurity(document.security, errors, stats);
  const summary = validateSummary(document.summary, errors, stats);

  const workspacePath = 'workspace';
  let workspace = { customProviders: [], adoptedProviders: [], gateway: { customFormat: null, providers: [], settingsCount: 0 }, profiles: [] };
  if (!isPlainObject(document.workspace)) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Workspace object is required', workspacePath);
  } else {
    checkKeys(document.workspace, WORKSPACE_FIELDS, workspacePath, errors);
    const customRaw = readArray(document.workspace.customProviders, `${workspacePath}.customProviders`, errors, MAX_CUSTOM_PROVIDERS);
    const adoptedRaw = readArray(document.workspace.adoptedProviders, `${workspacePath}.adoptedProviders`, errors, MAX_ADOPTED_PROVIDERS);
    const customProviders = customRaw
      .map((item, index) => validateCustomProvider(item, index, errors, warnings, stats))
      .filter(Boolean);
    const adoptedProviders = adoptedRaw
      .map((item, index) => validateAdoptedProvider(item, index, errors, warnings, stats))
      .filter(Boolean);
    const gateway = validateGateway(document.workspace.gateway, errors, stats);
    const profiles = validateProfiles(document.workspace.profiles, errors, stats);

    const seenProviderIds = new Map();
    validateProviderIds(customProviders, 'custom', `${workspacePath}.customProviders`, errors, seenProviderIds);
    validateProviderIds(adoptedProviders, 'adopted', `${workspacePath}.adoptedProviders`, errors, seenProviderIds);

    workspace = { customProviders, adoptedProviders, gateway, profiles };
  }

  const counts = {
    customProviders: workspace.customProviders.length,
    adoptedProviders: workspace.adoptedProviders.length,
    customModels: workspace.customProviders.reduce((n, p) => n + (p.models?.length || 0), 0),
    adoptedModels: workspace.adoptedProviders.reduce((n, p) => n + (p.models?.length || 0), 0),
    gatewaySettings: workspace.gateway.providers.length,
    profiles: workspace.profiles.length,
    invalid: stats.invalid,
    excluded: stats.invalid,
  };

  if (errors.length) {
    return { ok: false, errors, warnings, document: null, metadata, schemaVersion: metadata.schemaVersion, counts };
  }

  return {
    ok: true,
    errors: [],
    warnings,
    document: {
      format: WORKSPACE_BACKUP_KIND,
      schemaVersion: WORKSPACE_SCHEMA_VERSION,
      exportedAt: metadata.exportedAt,
      appVersion: metadata.appVersion,
      workspace,
      security,
      summary,
    },
    metadata,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    counts,
  };
}

/**
 * Parse untrusted backup text and validate it. The raw parsed object is never
 * returned; only a reconstructed allowlisted document is exposed on success.
 */
export function parseWorkspaceBackup(text, options = {}) {
  const errors = [];
  if (typeof text !== 'string' || !text.trim()) {
    addIssue(errors, 'INVALID_STRUCTURE', 'Backup file is empty', 'root');
    return { ok: false, errors, warnings: [], document: null, metadata: null, schemaVersion: null, counts: { invalid: 1, excluded: 1 } };
  }
  const maxBytes = Number.isInteger(options.maxBytes) ? options.maxBytes : WORKSPACE_IMPORT_LIMIT_BYTES;
  const maxChars = Number.isInteger(options.maxChars) ? options.maxChars : WORKSPACE_IMPORT_LIMIT_CHARS;
  const declaredBytes = Number.isInteger(options.byteSize) ? options.byteSize : null;
  const bytes = utf8ByteLength(text);
  if (bytes > maxBytes || text.length > maxChars || (declaredBytes !== null && declaredBytes > maxBytes)) {
    addIssue(errors, 'FILE_TOO_LARGE', 'Backup file exceeds the supported size', 'root');
    return { ok: false, errors, warnings: [], document: null, metadata: null, schemaVersion: null, counts: { invalid: 1, excluded: 1 } };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    addIssue(errors, 'MALFORMED_JSON', 'Backup file contains invalid JSON', 'root');
    return { ok: false, errors, warnings: [], document: null, metadata: null, schemaVersion: null, counts: { invalid: 1, excluded: 1 } };
  }
  const result = validateWorkspaceBackup(parsed, options);
  return { ...result, byteLength: bytes };
}

/** Sanitization convenience wrapper. Returns only the reconstructed document. */
export function sanitizeWorkspaceBackup(document, options = {}) {
  const result = validateWorkspaceBackup(document, options);
  return {
    ok: result.ok,
    sanitized: result.document,
    errors: result.errors,
    warnings: result.warnings,
  };
}

function collectProviderArray(value) {
  const ids = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item) ids.push(item);
      else if (isPlainObject(item) && typeof item.id === 'string' && item.id) ids.push(item.id);
    }
  }
  return ids;
}

function collectProviderModels(existing, options) {
  const out = new Map();
  const add = (providerId, models) => {
    if (typeof providerId !== 'string' || !Array.isArray(models)) return;
    const set = out.get(providerId) || new Set();
    for (const model of models) {
      const id = typeof model === 'string' ? model : isPlainObject(model) ? model.id : null;
      if (typeof id === 'string' && id) set.add(id);
    }
    out.set(providerId, set);
  };
  for (const field of ['customProviders', 'adoptedProviders', 'providers']) {
    for (const provider of collectProviderArray(existing?.[field])) {
      if (isPlainObject(provider)) add(provider.id, provider.models);
    }
  }
  const explicit = options.knownProviderModels || existing?.providerModels || existing?.knownProviderModels;
  if (explicit instanceof Map) {
    for (const [id, models] of explicit.entries()) add(id, models);
  } else if (isPlainObject(explicit)) {
    for (const [id, models] of Object.entries(explicit)) add(id, models);
  }
  return out;
}

function normalizeExisting(existing, options) {
  const customIds = toSet(existing?.customProviders);
  const adoptedIds = toSet(existing?.adoptedProviders);
  const profileIds = toSet(existing?.profiles);
  const knownProviderIds = toSet(options.knownProviderIds || existing?.knownProviderIds);
  for (const id of customIds) knownProviderIds.add(id);
  for (const id of adoptedIds) knownProviderIds.add(id);
  const gatewayProviderIds = toSet(options.gatewayProviderIds || existing?.gatewayProviderIds);
  if (!gatewayProviderIds.size && Array.isArray(existing?.gateway?.providers)) {
    for (const id of toSet(existing.gateway.providers)) gatewayProviderIds.add(id);
  }
  const gatewayCustomFormat = Object.prototype.hasOwnProperty.call(existing || {}, 'gatewayCustomFormat')
    ? existing.gatewayCustomFormat
    : existing?.gateway?.customFormat ?? null;
  return {
    customIds,
    adoptedIds,
    profileIds,
    knownProviderIds,
    gatewayProviderIds,
    gatewayCustomFormat,
    models: collectProviderModels(existing, options),
  };
}

/**
 * Detect conflicts between a validated backup and a caller-supplied snapshot of
 * the current workspace. This is read-only and does not plan any mutations.
 */
export function detectWorkspaceConflicts(parsed, existingWorkspace = {}, options = {}) {
  const result = parsed && parsed.document
    ? (parsed.ok ? parsed : { ok: false, errors: parsed.errors || [] })
    : validateWorkspaceBackup(parsed, options);
  if (!result.ok) return { ok: false, conflicts: [], errors: result.errors || [] };
  const existing = normalizeExisting(existingWorkspace, options);
  const conflicts = [];
  const add = (code, kind, id, path) => {
    if (!conflicts.some((c) => c.code === code && c.kind === kind && c.id === id && c.path === path)) {
      conflicts.push({ code, kind, id, path });
    }
  };
  result.document.workspace.customProviders.forEach((provider, index) => {
    const path = `workspace.customProviders[${index}]`;
    if (existing.customIds.has(provider.id) || existing.adoptedIds.has(provider.id) || existing.knownProviderIds.has(provider.id)) {
      add('DUPLICATE_PROVIDER', 'custom-provider', provider.id, path);
    }
    if (existing.adoptedIds.has(provider.id)) add('CROSS_CATEGORY_COLLISION', 'custom-provider', provider.id, path);
  });
  result.document.workspace.adoptedProviders.forEach((provider, index) => {
    const path = `workspace.adoptedProviders[${index}]`;
    if (existing.adoptedIds.has(provider.id) || existing.customIds.has(provider.id) || existing.knownProviderIds.has(provider.id)) {
      add('DUPLICATE_PROVIDER', 'adopted-provider', provider.id, path);
    }
    if (existing.customIds.has(provider.id)) add('CROSS_CATEGORY_COLLISION', 'adopted-provider', provider.id, path);
  });
  const seenProfiles = new Set();
  result.document.workspace.profiles.forEach((profile, index) => {
    const path = `workspace.profiles[${index}]`;
    if (existing.profileIds.has(profile.id)) add('DUPLICATE_PROFILE', 'profile', profile.id, path);
    if (seenProfiles.has(profile.id)) add('DUPLICATE_PROFILE', 'profile', profile.id, path);
    seenProfiles.add(profile.id);
  });
  result.document.workspace.gateway.providers.forEach((entry, index) => {
    const path = `workspace.gateway.providers[${index}]`;
    if (existing.gatewayProviderIds.has(entry.provider)) {
      add('DUPLICATE_GATEWAY_SETTING', 'gateway-provider', entry.provider, path);
    }
  });
  return { ok: true, conflicts, errors: [] };
}

function generateRemapId(kind, originalId, usedIds, options, errors) {
  const prefixes = {
    'custom-provider': 'cst:imported-',
    'adopted-provider': 'dyn:imported-',
    profile: 'p_import',
  };
  const pattern = kind === 'profile' ? SAFE_PROFILE_ID_RE : SAFE_PROVIDER_RE;
  const makeId = typeof options.makeId === 'function'
    ? options.makeId
    : ({ prefix, attempt }) => `${prefix}${attempt}`;
  for (let attempt = 1; attempt <= 100; attempt++) {
    let candidate;
    try {
      candidate = makeId({ kind, originalId, prefix: prefixes[kind], attempt, usedIds: new Set(usedIds) });
    } catch {
      candidate = null;
    }
    if (typeof candidate !== 'string' || !pattern.test(candidate) || usedIds.has(candidate)) continue;
    usedIds.add(candidate);
    return candidate;
  }
  addIssue(errors, 'ID_GENERATION_COLLISION', 'Unable to generate a non-colliding id', `idGeneration.${kind}`);
  return null;
}

function addModelWarnings(entries, pathPrefix, knownModels, warnings) {
  entries.forEach((entry, index) => {
    const ref = entry.model || entry.profile?.model;
    if (!ref) return;
    const path = `${pathPrefix}[${index}].model`;
    const matches = [...knownModels.entries()].some(([, models]) => models.has(ref));
    if (!matches) addIssue(warnings, 'INVALID_MODEL_REFERENCE', 'Referenced model was not found', path);
  });
}

function emptyCounts() {
  return { customProviders: 0, adoptedProviders: 0, gatewaySettings: 0, profiles: 0 };
}

function buildPlan(parsed, existingWorkspace, options) {
  const errors = [...(parsed.errors || [])];
  const warnings = [...(parsed.warnings || [])];
  const mode = options.mode === undefined ? 'skip' : options.mode;
  if (!['skip', 'copy'].includes(mode)) {
    addIssue(errors, 'INVALID_MODE', 'Unsupported import mode', 'mode');
  }
  const document = parsed.ok ? parsed.document : null;
  const existing = normalizeExisting(existingWorkspace, options);
  const backupIds = new Set([...existing.knownProviderIds, ...existing.profileIds]);
  for (const provider of document?.workspace.customProviders || []) backupIds.add(provider.id);
  for (const provider of document?.workspace.adoptedProviders || []) backupIds.add(provider.id);
  for (const profile of document?.workspace.profiles || []) backupIds.add(profile.id);
  const usedIds = new Set(backupIds);

  const plan = {
    ok: false,
    canProceed: false,
    format: WORKSPACE_BACKUP_KIND,
    schemaVersion: parsed.schemaVersion ?? null,
    mode,
    metadata: parsed.metadata ? { ...parsed.metadata } : null,
    customProviders: [],
    adoptedProviders: [],
    gateway: { customFormat: null, providers: [], settingsCount: 0 },
    profiles: [],
    skipped: { ...emptyCounts(), total: 0 },
    idMappings: {
      customProviders: {},
      adoptedProviders: {},
      profiles: {},
      references: { gatewayProviderIds: {}, profileProviderIds: {} },
    },
    missingReferences: [],
    invalidRecords: parsed.counts?.invalid || 0,
    excludedRecords: parsed.counts?.excluded || 0,
    errors,
    warnings,
    counts: { ...emptyCounts(), skippedDuplicates: 0, errors: errors.length, warnings: warnings.length },
  };
  if (!document || !['skip', 'copy'].includes(mode)) {
    plan.errors = errors;
    plan.counts.errors = errors.length;
    return plan;
  }

  const providerMappings = {};
  const importProviders = (list, category) => {
    const target = category === 'custom' ? plan.customProviders : plan.adoptedProviders;
    const existingIds = category === 'custom' ? existing.customIds : existing.adoptedIds;
    list.forEach((provider, index) => {
      const path = `workspace.${category === 'custom' ? 'customProviders' : 'adoptedProviders'}[${index}]`;
      const conflicts = existingIds.has(provider.id)
        || existing.knownProviderIds.has(provider.id)
        || (category === 'custom' ? existing.adoptedIds.has(provider.id) : existing.customIds.has(provider.id));
      let next = provider;
      if (mode === 'copy') {
        const newId = generateRemapId(`${category}-provider`, provider.id, usedIds, options, errors);
        if (!newId) return;
        next = { ...provider, id: newId };
        providerMappings[provider.id] = newId;
        plan.idMappings[category === 'custom' ? 'customProviders' : 'adoptedProviders'][provider.id] = newId;
      } else if (conflicts) {
        plan.skipped[category === 'custom' ? 'customProviders' : 'adoptedProviders']++;
        return;
      }
      target.push(next);
    });
  };
  importProviders(document.workspace.customProviders, 'custom');
  importProviders(document.workspace.adoptedProviders, 'adopted');

  const backupProviderIds = new Set([
    ...document.workspace.customProviders.map((p) => p.id),
    ...document.workspace.adoptedProviders.map((p) => p.id),
  ]);
  const resolvedProviderIds = new Set([...existing.knownProviderIds, ...Object.values(providerMappings)]);

  // Gateway settings: never overwrite an existing provider's settings. In copy
  // mode, imported provider references are remapped to the generated ids.
  const gateway = document.workspace.gateway;
  if (!existing.gatewayCustomFormat) {
    plan.gateway.customFormat = gateway.customFormat;
  }
  gateway.providers.forEach((entry, index) => {
    const path = `workspace.gateway.providers[${index}]`;
    const inBackup = backupProviderIds.has(entry.provider);
    const existingGateway = existing.gatewayProviderIds.has(entry.provider);
    const knownElsewhere = existing.knownProviderIds.has(entry.provider);
    if ((mode === 'skip' && existingGateway) || (!inBackup && knownElsewhere)) {
      plan.skipped.gatewaySettings++;
      return;
    }
    let next = { ...entry };
    if (providerMappings[entry.provider]) {
      const newId = providerMappings[entry.provider];
      next.provider = newId;
      plan.idMappings.references.gatewayProviderIds[entry.provider] = newId;
    }
    if (!resolvedProviderIds.has(next.provider)) {
      const warning = issue('MISSING_PROVIDER_REFERENCE', 'Gateway setting references an unknown provider', `${path}.provider`);
      warnings.push(warning);
      plan.missingReferences.push(warning);
    }
    plan.gateway.providers.push(next);
  });
  plan.gateway.settingsCount = plan.gateway.providers.length + (plan.gateway.customFormat ? 1 : 0);

  const seenProfileIds = new Set();
  document.workspace.profiles.forEach((profile, index) => {
    const path = `workspace.profiles[${index}]`;
    const duplicateInBackup = seenProfileIds.has(profile.id);
    seenProfileIds.add(profile.id);
    const exists = existing.profileIds.has(profile.id);
    if (mode === 'skip' && (exists || duplicateInBackup)) {
      plan.skipped.profiles++;
      return;
    }
    let next = { ...profile };
    if (mode === 'copy') {
      const newId = generateRemapId('profile', profile.id, usedIds, options, errors);
      if (!newId) return;
      next.id = newId;
      plan.idMappings.profiles[profile.id] = newId;
    }
    if (profile.provider) {
      if (providerMappings[profile.provider]) {
        next.provider = providerMappings[profile.provider];
        plan.idMappings.references.profileProviderIds[profile.provider] = providerMappings[profile.provider];
      }
      if (!resolvedProviderIds.has(next.provider)) {
        const warning = issue('MISSING_PROVIDER_REFERENCE', 'Profile references an unknown provider', `${path}.provider`);
        warnings.push(warning);
        plan.missingReferences.push(warning);
      }
    }
    plan.profiles.push(next);
  });

  const knownModels = new Map(existing.models);
  const addImportedModels = (providers) => {
    for (const provider of providers) {
      const set = knownModels.get(provider.id) || new Set();
      for (const model of provider.models || []) set.add(model.id);
      knownModels.set(provider.id, set);
    }
  };
  addImportedModels(plan.customProviders);
  addImportedModels(plan.adoptedProviders);
  addModelWarnings(plan.gateway.providers, 'planned.gateway.providers', knownModels, warnings);
  addModelWarnings(plan.profiles, 'planned.profiles', knownModels, warnings);

  plan.skipped.total = Object.values(plan.skipped).filter((n) => typeof n === 'number').reduce((a, b) => a + b, 0);
  plan.counts = {
    ...emptyCounts(),
    customProviders: plan.customProviders.length,
    adoptedProviders: plan.adoptedProviders.length,
    gatewaySettings: plan.gateway.providers.length,
    profiles: plan.profiles.length,
    skippedDuplicates: plan.skipped.total,
    errors: errors.length,
    warnings: warnings.length,
  };
  plan.errors = errors;
  plan.warnings = warnings;
  plan.ok = errors.length === 0;
  plan.canProceed = errors.length === 0;
  return plan;
}

/**
 * Build a pure import preview plan. Input may be raw backup text, a validated
 * parsed result, or a raw backup object. No writes of any kind are performed.
 */
export function buildWorkspaceImportPlan(input, existingWorkspace = {}, options = {}) {
  let parsed;
  if (typeof input === 'string') parsed = parseWorkspaceBackup(input, options);
  else if (input && typeof input === 'object' && typeof input.ok === 'boolean' && ('document' in input || 'errors' in input)) parsed = input;
  else parsed = validateWorkspaceBackup(input, options);
  return buildPlan(parsed, existingWorkspace, options);
}
