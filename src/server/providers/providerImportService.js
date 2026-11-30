// Provider Import Execution (Phase 4) — server-side execution of validated
// workspace provider backups into the existing custom/dynamic provider stores.
//
// This module treats the entire HTTP request as hostile. It re-runs the pure
// Phase 3 workspace validation on the server, applies its own strict request
// checks, reconstructs records in the shapes used by the existing stores,
// validates the complete final batch, writes through the existing atomic store
// helpers, re-reads, and compensates on failure. It never writes credentials,
// base64 logos, runtime test state, Claude configuration, or raw backup objects.
//
// The two stores are separate files and therefore are NOT one atomic
// transaction. Cross-store compensation is best-effort and explicitly reported.

import { validateWorkspaceBackup } from '../../../public/src/core/workspaceImport.js';
import { PROVIDERS } from './registry.js';
import { buildCustomProviderRecord, deleteCustomProvider, validateCustomProvider } from './custom/customProviderService.js';
import { loadCustomProviderState, writeCustomProviderState } from './custom/customProviderStore.js';
import { loadDynamicProviders, saveDynamicProviders } from './dynamic/dynamicProviderStore.js';
import { removeDynamicProviderRecord } from './dynamic/dynamicProviderService.js';
import { validateOutboundUrl } from '../utils/urlPolicy.js';

export const PROVIDER_IMPORT_LIMIT_BYTES = 5 * 1024 * 1024;
export const PROVIDER_IMPORT_LIMIT_CHARS = 5_000_000;

const CUSTOM_STORE_VERSION = '2.1.0';
const DYNAMIC_STORE_VERSION = '1.8.0';
const MAX_CUSTOM_PROVIDERS = 200;
const MAX_DYNAMIC_PROVIDERS = 500;
const MAX_ID_MAPPINGS = 700;
const MAX_IMPORT_DEPTH = 16;

const REQUEST_FIELDS = ['backup', 'mode', 'idMappings', 'transactionId'];
const ROLLBACK_FIELDS = ['transactionId', 'customIds', 'adoptedIds'];
const MAPPING_FIELDS = ['customProviders', 'adoptedProviders'];
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SAFE_TX_RE = /^wr_[a-z0-9]{6,28}$/;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_FIELD_RE = /(api[_-]?key|key|token|secret|password|passwd|credential|authorization|auth|session)/i;
const EXECUTABLE_SCHEME_RE = /^(javascript|data|file|blob):/i;
// Uploaded provider logos are the only portable non-network payload accepted.
// The allowlist matches /api/custom-providers/logo-upload and the custom store.
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:svg\+xml|png|x-icon|ico|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_URL = 700000;
const LOGO_MODES = new Set(['website', 'file', 'initials']);
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/i;
const PROXY_TOKEN_RE = /\b(?:proxy[_-]?token|proxy[_-]?authorization|auth[_-]?token|access[_-]?token|refresh[_-]?token)\b\s*[:=]\s*[^\s,;]+/i;
const CREDENTIAL_VALUE_RE = /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}|tr_[A-Za-z0-9_-]{8,}|github_pat_[A-Za-z0-9_]{8,}|ghp_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|npm_[A-Za-z0-9]{8,}|AIza[A-Za-z0-9_-]{8,})\b/;
const ENV_ASSIGNMENT_RE = /\b[A-Z][A-Z0-9_]*(?:API[_-]?KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*\s*=\s*\S+/i;
const ABSOLUTE_PATH_RE = /(^|[\s"'(])\/(?:Users|home|private|tmp|var|etc|opt|mnt|Volumes)\/|(^|[\s"'(])[A-Za-z]:[\\/]|\\\\/;
const COOKIE_VALUE_RE = /\b(?:Set-Cookie|JSESSIONID|PHPSESSID|session[_-]?id)\b\s*[:=]/i;

const CUSTOM_FORMATS = ['openai', 'anthropic', 'gemini', 'unknown'];
const CUSTOM_LIFECYCLES = ['active', 'inactive'];
const CUSTOM_INTEGRATIONS = ['unverified', 'metadata-only'];
const CUSTOM_MODEL_STATUSES = ['unknown', 'verified'];
const CUSTOM_PROVENANCE_SOURCES = ['user-created', 'workspace-import'];

const DYNAMIC_ADAPTER_FORMATS = ['openai', 'anthropic', 'gemini'];
const DYNAMIC_INTEGRATION_LEVELS = ['unknown', 'metadata-only', 'configurable', 'adapter-ready'];
const DYNAMIC_LIFECYCLES = ['unknown', 'alpha', 'beta', 'production', 'stable', 'deprecated'];
const DYNAMIC_STATUSES = ['active', 'inactive'];
const DYNAMIC_ACCESS_TYPES = ['free', 'paid', 'unknown'];
const DYNAMIC_PRICING_STATUSES = ['free', 'paid', 'unknown'];
const DYNAMIC_MODEL_STATUSES = ['discovered', 'unknown'];
const DYNAMIC_ADOPTED_VIA = ['ecosystem-adopt', 'workspace-import'];

const CUSTOM_RECORD_FIELDS = [
  'id', 'origin', 'registryType', 'identity', 'api', 'authentication', 'logo', 'modelSupport',
  'integration', 'connection', 'provenance', 'lifecycle', 'createdAt', 'updatedAt',
];
const CUSTOM_IDENTITY_FIELDS = ['name', 'website', 'description'];
const CUSTOM_API_FIELDS = ['baseUrl', 'format'];
const CUSTOM_AUTH_FIELDS = ['required', 'type'];
const CUSTOM_LOGO_FIELDS = ['mode', 'url', 'source', 'status'];
const CUSTOM_INTEGRATION_RECORD_FIELDS = ['status'];
const CUSTOM_CONNECTION_FIELDS = ['status', 'lastTestedAt'];
const CUSTOM_PROVENANCE_RECORD_FIELDS = ['source', 'createdAt', 'updatedAt', 'importTransactionId'];
const CUSTOM_MODEL_SUPPORT_FIELDS = ['status', 'count', 'models'];
const CUSTOM_MODEL_FIELDS = [
  'id', 'name', 'pricing', 'context_length', 'capabilities', 'api',
  'supports_tool_calling', 'supports_image_generation',
];

const DYNAMIC_RECORD_FIELDS = [
  '_v', 'id', 'slug', 'name', 'origin', 'ecosystemId', 'status', 'lifecycle', 'adoptedAt',
  'updatedAt', 'discoveredAt', 'website', 'documentationUrl', 'logo', 'source', 'capabilities',
  'access', 'integration', 'modelSupport', 'compatibilityNote', 'provenance',
];
const DYNAMIC_LOGO_FIELDS = ['mode', 'url', 'source', 'status'];
const DYNAMIC_SOURCE_FIELDS = ['type', 'name', 'url', 'confidence'];
const DYNAMIC_CAPABILITY_FIELDS = ['openaiCompatible', 'anthropicCompatible', 'customBaseUrl', 'modelDiscovery'];
const DYNAMIC_ACCESS_FIELDS = ['type', 'requiresApiKey', 'pricingStatus'];
const DYNAMIC_INTEGRATION_RECORD_FIELDS = ['level', 'adapterType', 'status', 'baseUrl', 'format'];
const DYNAMIC_PROVENANCE_FIELDS = ['ecosystemRecordId', 'discoveredAt', 'adoptedVia', 'importTransactionId'];
const DYNAMIC_MODEL_SUPPORT_FIELDS = ['status', 'count', 'lastUpdated', 'models'];
const DYNAMIC_MODEL_FIELDS = ['modelId', 'id', 'name', 'source', 'accessType', 'availability', 'pricing', 'contextLength'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));
const isSafeLogoDataUrl = (value) => typeof value === 'string'
  && value.length <= MAX_LOGO_URL
  && SAFE_DATA_IMAGE_RE.test(value);
const isLogoUrlPath = (path) => /\.logo\.url$/.test(path);

class ImportRecordError extends Error {
  constructor(code, message, path) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

class ImportFailure extends Error {
  constructor(code, message, path = 'root') {
    super(message);
    this.code = code;
    this.path = path;
  }
}

function issue(code, message, path = 'root') {
  return { code, message, path };
}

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

function credentialBearingUrl(value) {
  if (!value.includes('://')) return false;
  try {
    const url = new URL(value);
    return !!(url.username || url.password || [...url.searchParams.keys()].some((name) => SECRET_FIELD_RE.test(name)));
  } catch {
    return false;
  }
}

// Full-request scan, including wrapper fields the Phase 3 validator never sees.
function scanRequest(value, errors, path = 'root', depth = 1) {
  if (depth > MAX_IMPORT_DEPTH) {
    errors.push(issue('MAX_DEPTH_EXCEEDED', 'Request nesting is too deep', path));
    return;
  }
  if (typeof value === 'string') {
    if (BEARER_RE.test(value) || PROXY_TOKEN_RE.test(value) || CREDENTIAL_VALUE_RE.test(value) || ENV_ASSIGNMENT_RE.test(value)) {
      errors.push(issue('SECRET_FIELD_DETECTED', 'Credential-shaped value detected', path));
    }
    if (EXECUTABLE_SCHEME_RE.test(value) && !(isLogoUrlPath(path) && isSafeLogoDataUrl(value))) {
      errors.push(issue('UNSAFE_URL', 'Executable or credential-bearing URL detected', path));
    }
    if (credentialBearingUrl(value)) {
      errors.push(issue('UNSAFE_URL', 'Credential-bearing URL detected', path));
    }
    if (ABSOLUTE_PATH_RE.test(value) || COOKIE_VALUE_RE.test(value)) {
      errors.push(issue('FORBIDDEN_CONTENT', 'Filesystem path or session content detected', path));
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanRequest(item, errors, `${path}[${index}]`, depth + 1));
    return;
  }
  if (!isPlainObject(value)) {
    errors.push(issue('INVALID_STRUCTURE', 'Unsupported value type', path));
    return;
  }
  for (const key of Object.keys(value)) {
    const child = `${path}.${/^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,119}$/.test(key) ? key : '[unsafe-key]'}`;
    if (DANGEROUS_KEYS.has(key)) errors.push(issue('PROTOTYPE_POLLUTION', 'Prototype-pollution key rejected', child));
    else if (SECRET_FIELD_RE.test(key)) errors.push(issue('SECRET_FIELD_DETECTED', 'Secret-shaped field rejected', child));
    scanRequest(value[key], errors, child, depth + 1);
  }
}

function validateRequestShape(request) {
  const errors = [];
  if (!isPlainObject(request)) {
    return { ok: false, errors: [issue('INVALID_REQUEST', 'Request body must be a JSON object')], warnings: [] };
  }
  scanRequest(request, errors);

  let text;
  try { text = JSON.stringify(request); } catch {
    errors.push(issue('INVALID_STRUCTURE', 'Request body is not JSON-serializable'));
    text = '';
  }
  if (utf8ByteLength(text) > PROVIDER_IMPORT_LIMIT_BYTES || text.length > PROVIDER_IMPORT_LIMIT_CHARS) {
    errors.push(issue('PAYLOAD_TOO_LARGE', 'Provider import request exceeds the supported size'));
  }

  for (const key of Object.keys(request)) {
    if (!REQUEST_FIELDS.includes(key)) errors.push(issue('UNEXPECTED_FIELD', 'Unexpected request field', `root.${key}`));
  }

  const mode = request.mode === undefined ? 'skip' : request.mode;
  if (!['skip', 'copy'].includes(mode)) {
    errors.push(issue('INVALID_MODE', 'Mode must be skip or copy', 'mode'));
  }

  const transactionId = request.transactionId;
  if (transactionId !== undefined && (typeof transactionId !== 'string' || !SAFE_TX_RE.test(transactionId))) {
    errors.push(issue('INVALID_TRANSACTION_ID', 'Transaction id is unsupported', 'transactionId'));
  }

  const rawMappings = request.idMappings === undefined ? {} : request.idMappings;
  if (!isPlainObject(rawMappings)) {
    errors.push(issue('INVALID_ID_MAPPING', 'ID mappings must be an object', 'idMappings'));
  }
  const mappings = { customProviders: {}, adoptedProviders: {} };
  if (isPlainObject(rawMappings)) {
    for (const key of Object.keys(rawMappings)) {
      if (!MAPPING_FIELDS.includes(key)) {
        errors.push(issue('INVALID_ID_MAPPING', 'Unsupported ID mapping category', `idMappings.${key}`));
      }
    }
    for (const field of MAPPING_FIELDS) {
      const source = rawMappings[field];
      if (source === undefined || source === null) continue;
      if (!isPlainObject(source)) {
        errors.push(issue('INVALID_ID_MAPPING', 'ID mapping category must be an object', `idMappings.${field}`));
        continue;
      }
      for (const oldId of Object.keys(source)) {
        const newId = source[oldId];
        const path = `idMappings.${field}.${oldId}`;
        if (!SAFE_REF_RE.test(oldId) || typeof newId !== 'string' || !SAFE_REF_RE.test(newId)) {
          errors.push(issue('INVALID_ID_MAPPING', 'ID mapping contains an invalid provider id', path));
          continue;
        }
        if (mode === 'skip') {
          errors.push(issue('INVALID_ID_MAPPING', 'ID mappings are only supported in copy mode', path));
          continue;
        }
        if (oldId === newId) {
          errors.push(issue('INVALID_ID_MAPPING', 'Copy mappings must generate a new provider id', path));
          continue;
        }
        mappings[field][oldId] = newId;
      }
    }
    const targets = new Set();
    for (const field of MAPPING_FIELDS) {
      for (const [oldId, newId] of Object.entries(mappings[field])) {
        if (targets.has(newId)) {
          errors.push(issue('INVALID_ID_MAPPING', 'Copy mapping targets must be unique', `idMappings.${field}.${oldId}`));
        }
        targets.add(newId);
      }
    }
    if (Object.keys(mappings.customProviders).length + Object.keys(mappings.adoptedProviders).length > MAX_ID_MAPPINGS) {
      errors.push(issue('RECORD_COUNT_EXCEEDED', 'Too many ID mappings', 'idMappings'));
    }
  }

  if (!isPlainObject(request.backup)) {
    errors.push(issue('INVALID_STRUCTURE', 'A workspace backup object is required', 'backup'));
    return { ok: false, errors, warnings: [], mode, mappings, transactionId, parsed: null };
  }

  const parsed = validateWorkspaceBackup(request.backup);
  errors.push(...parsed.errors);
  const warnings = [...parsed.warnings];

  if (parsed.ok) {
    const present = {
      customProviders: new Set(parsed.document.workspace.customProviders.map((p) => p.id)),
      adoptedProviders: new Set(parsed.document.workspace.adoptedProviders.map((p) => p.id)),
    };
    for (const field of MAPPING_FIELDS) {
      for (const oldId of Object.keys(mappings[field])) {
        if (!present[field].has(oldId)) {
          errors.push(issue('INVALID_ID_MAPPING', 'ID mapping references an unknown provider', `idMappings.${field}.${oldId}`));
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, warnings, mode, mappings, transactionId, parsed };
}

function normalizeCustomState(value) {
  const providers = Array.isArray(value) ? value : (isPlainObject(value) && Array.isArray(value.providers) ? value.providers : []);
  return { _v: CUSTOM_STORE_VERSION, providers: clone(providers) };
}

function normalizeDynamicState(value) {
  const providers = isPlainObject(value) && Array.isArray(value.providers) ? value.providers : [];
  return { _v: DYNAMIC_STORE_VERSION, providers: clone(providers) };
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  return keysA.length === keysB.length && keysA.every((key, index) => key === keysB[index] && deepEqual(a[key], b[key]));
}

function assertImportedUrl(value, path, errors, { requireHttps = false } = {}) {
  if (!value) return;
  if (isLogoUrlPath(path) && isSafeLogoDataUrl(value)) return;
  if (typeof value !== 'string' || !validateOutboundUrl(value, { requireHttps }).ok) {
    errors.push(issue('UNSAFE_URL', 'Imported URL is not allowed', path));
  }
}

function assertAllowedKeys(value, allowed, path, errors) {
  if (!isPlainObject(value)) {
    errors.push(issue('INVALID_FINAL_RECORD', 'Stored record section must be an object', path));
    return;
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(issue('INVALID_FINAL_RECORD', 'Unexpected stored field rejected', `${path}.${key}`));
  }
}

function assertSafeStoredStrings(value, path, errors) {
  if (typeof value === 'string') {
    if (BEARER_RE.test(value) || PROXY_TOKEN_RE.test(value) || CREDENTIAL_VALUE_RE.test(value) || ENV_ASSIGNMENT_RE.test(value)) {
      errors.push(issue('SECRET_FIELD_DETECTED', 'Credential-shaped value detected in stored record', path));
    }
    if (EXECUTABLE_SCHEME_RE.test(value) && !(isLogoUrlPath(path) && isSafeLogoDataUrl(value))) {
      errors.push(issue('UNSAFE_URL', 'Unsafe URL detected in stored record', path));
    }
    if (credentialBearingUrl(value)) {
      errors.push(issue('UNSAFE_URL', 'Unsafe URL detected in stored record', path));
    }
    if (ABSOLUTE_PATH_RE.test(value) || COOKIE_VALUE_RE.test(value)) {
      errors.push(issue('FORBIDDEN_CONTENT', 'Path or session content detected in stored record', path));
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafeStoredStrings(item, `${path}[${index}]`, errors));
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key)) errors.push(issue('PROTOTYPE_POLLUTION', 'Prototype-pollution key rejected in stored record', `${path}.${key}`));
      assertSafeStoredStrings(value[key], `${path}.${key}`, errors);
    }
  }
}

function validateFinalCustomRecord(record, path, errors) {
  assertAllowedKeys(record, CUSTOM_RECORD_FIELDS, path, errors);
  if (!SAFE_REF_RE.test(record.id || '')) errors.push(issue('INVALID_FINAL_RECORD', 'Stored provider id is invalid', `${path}.id`));
  assertAllowedKeys(record.identity, CUSTOM_IDENTITY_FIELDS, `${path}.identity`, errors);
  assertAllowedKeys(record.api, CUSTOM_API_FIELDS, `${path}.api`, errors);
  assertAllowedKeys(record.authentication, CUSTOM_AUTH_FIELDS, `${path}.authentication`, errors);
  assertAllowedKeys(record.logo, CUSTOM_LOGO_FIELDS, `${path}.logo`, errors);
  assertAllowedKeys(record.integration, CUSTOM_INTEGRATION_RECORD_FIELDS, `${path}.integration`, errors);
  assertAllowedKeys(record.connection, CUSTOM_CONNECTION_FIELDS, `${path}.connection`, errors);
  assertAllowedKeys(record.provenance, CUSTOM_PROVENANCE_RECORD_FIELDS, `${path}.provenance`, errors);
  assertAllowedKeys(record.modelSupport, CUSTOM_MODEL_SUPPORT_FIELDS, `${path}.modelSupport`, errors);
  if (record.logo?.mode && !LOGO_MODES.has(record.logo.mode)) {
    errors.push(issue('INVALID_FINAL_RECORD', 'Stored logo setting is unsupported', `${path}.logo.mode`));
  }
  assertImportedUrl(record.logo?.url, `${path}.logo.url`, errors, { requireHttps: true });
  assertImportedUrl(record.api?.baseUrl, `${path}.api.baseUrl`, errors, { requireHttps: true });
  assertImportedUrl(record.identity?.website, `${path}.identity.website`, errors);
  (record.modelSupport?.models || []).forEach((model, index) => {
    assertAllowedKeys(model, CUSTOM_MODEL_FIELDS, `${path}.modelSupport.models[${index}]`, errors);
  });
  assertSafeStoredStrings(record, path, errors);
}

function validateFinalDynamicRecord(record, path, errors) {
  assertAllowedKeys(record, DYNAMIC_RECORD_FIELDS, path, errors);
  if (record._v !== DYNAMIC_STORE_VERSION) errors.push(issue('INVALID_FINAL_RECORD', 'Stored dynamic schema version is invalid', `${path}._v`));
  if (!SAFE_REF_RE.test(record.id || '')) errors.push(issue('INVALID_FINAL_RECORD', 'Stored provider id is invalid', `${path}.id`));
  assertAllowedKeys(record.logo, DYNAMIC_LOGO_FIELDS, `${path}.logo`, errors);
  assertAllowedKeys(record.source, DYNAMIC_SOURCE_FIELDS, `${path}.source`, errors);
  assertAllowedKeys(record.capabilities, DYNAMIC_CAPABILITY_FIELDS, `${path}.capabilities`, errors);
  assertAllowedKeys(record.access, DYNAMIC_ACCESS_FIELDS, `${path}.access`, errors);
  assertAllowedKeys(record.integration, DYNAMIC_INTEGRATION_RECORD_FIELDS, `${path}.integration`, errors);
  assertAllowedKeys(record.provenance, DYNAMIC_PROVENANCE_FIELDS, `${path}.provenance`, errors);
  assertAllowedKeys(record.modelSupport, DYNAMIC_MODEL_SUPPORT_FIELDS, `${path}.modelSupport`, errors);
  if (record.logo?.mode && !LOGO_MODES.has(record.logo.mode)) {
    errors.push(issue('INVALID_FINAL_RECORD', 'Stored logo setting is unsupported', `${path}.logo.mode`));
  }
  assertImportedUrl(record.logo?.url, `${path}.logo.url`, errors, { requireHttps: true });
  assertImportedUrl(record.website, `${path}.website`, errors);
  assertImportedUrl(record.documentationUrl, `${path}.documentationUrl`, errors);
  assertImportedUrl(record.source?.url, `${path}.source.url`, errors);
  assertImportedUrl(record.integration?.baseUrl, `${path}.integration.baseUrl`, errors);
  if (record.integration?.adapterType && !DYNAMIC_ADAPTER_FORMATS.includes(record.integration.adapterType)) {
    errors.push(issue('INVALID_FINAL_RECORD', 'Stored adapter type is unsupported', `${path}.integration.adapterType`));
  }
  (record.modelSupport?.models || []).forEach((model, index) => {
    assertAllowedKeys(model, DYNAMIC_MODEL_FIELDS, `${path}.modelSupport.models[${index}]`, errors);
  });
  assertSafeStoredStrings(record, path, errors);
}

function normalizeAdapterFormat(value, path) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new ImportRecordError('INVALID_ADOPTED_PROVIDER', 'Adapter format is invalid', path);
  const lower = value.trim().toLowerCase();
  if (lower === 'openai-compatible' || lower === 'openai') return 'openai';
  if (lower === 'anthropic-compatible' || lower === 'anthropic') return 'anthropic';
  if (lower === 'gemini') return 'gemini';
  throw new ImportRecordError('UNSUPPORTED_INTEGRATION', 'Adapter format is unsupported', path);
}

function slugify(name) {
  return (name || 'provider')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'provider';
}

function normalizedImportedLogo(raw) {
  if (typeof raw === 'string') {
    return { mode: 'website', url: raw || null, source: 'website', status: raw ? 'resolved' : 'none' };
  }
  const logo = isPlainObject(raw) ? raw : {};
  const url = typeof logo.url === 'string' && logo.url ? logo.url : null;
  const candidateSource = typeof logo.source === 'string' && logo.source
    && !['keep', 'current'].includes(logo.source.toLowerCase()) ? logo.source : null;
  const derivedMode = candidateSource?.toLowerCase() === 'upload' ? 'file'
    : ['generated', 'fallback'].includes(candidateSource?.toLowerCase()) ? 'initials' : 'website';
  const mode = LOGO_MODES.has(logo.mode) ? logo.mode : derivedMode;
  const source = candidateSource || (mode === 'file' ? 'upload' : mode === 'initials' ? 'generated' : 'website');
  const status = typeof logo.status === 'string' && logo.status
    ? logo.status : (url ? 'resolved' : mode === 'initials' ? 'available' : 'none');
  return { mode, url, source, status };
}

function buildCustomModels(provider, path) {
  if (!Array.isArray(provider.models)) return [];
  return provider.models.map((model, index) => {
    const modelPath = `${path}.models[${index}]`;
    if (!isPlainObject(model) || typeof model.id !== 'string' || !model.id) {
      throw new ImportRecordError('MALFORMED_MODEL', 'Custom model record is invalid', modelPath);
    }
    return {
      id: model.id,
      name: model.name || model.id,
      pricing: isPlainObject(model.pricing) ? clone(model.pricing) : null,
      context_length: Number.isInteger(model.contextLength) ? model.contextLength : null,
      capabilities: null,
      api: typeof model.api === 'string' && model.api ? model.api : null,
      supports_tool_calling: typeof model.supportsToolCalling === 'boolean' ? model.supportsToolCalling : null,
      supports_image_generation: typeof model.supportsImageGeneration === 'boolean' ? model.supportsImageGeneration : null,
    };
  });
}

function buildCustomRecord(provider, targetId, path, warnings, transactionId) {
  if (provider.origin && provider.origin !== 'custom') {
    throw new ImportRecordError('INVALID_CATEGORY', 'Custom provider origin is invalid', `${path}.origin`);
  }
  if (provider.registryType && provider.registryType !== 'custom') {
    throw new ImportRecordError('INVALID_CATEGORY', 'Custom provider registry type is invalid', `${path}.registryType`);
  }
  const lifecycle = provider.lifecycle || 'active';
  if (!CUSTOM_LIFECYCLES.includes(lifecycle)) {
    throw new ImportRecordError('UNSUPPORTED_LIFECYCLE', 'Custom provider lifecycle is unsupported', `${path}.lifecycle`);
  }
  const integrationStatus = provider.integration || 'unverified';
  if (!CUSTOM_INTEGRATIONS.includes(integrationStatus)) {
    throw new ImportRecordError('UNSUPPORTED_INTEGRATION', 'Custom provider integration is unsupported', `${path}.integration`);
  }
  const modelStatus = provider.modelSupportStatus || 'unknown';
  if (!CUSTOM_MODEL_STATUSES.includes(modelStatus)) {
    throw new ImportRecordError('UNSUPPORTED_MODEL_STATUS', 'Custom model support status is unsupported', `${path}.modelSupportStatus`);
  }
  const provenanceSource = provider.provenance?.source || 'user-created';
  if (!CUSTOM_PROVENANCE_SOURCES.includes(provenanceSource)) {
    throw new ImportRecordError('INVALID_PROVENANCE', 'Custom provider provenance source is unsupported', `${path}.provenance.source`);
  }

  const flat = {
    id: targetId,
    name: provider.name,
    website: provider.website || undefined,
    baseUrl: provider.baseUrl || undefined,
    description: provider.description || undefined,
    format: provider.format || undefined,
    logo: normalizedImportedLogo(provider.logo),
  };
  const validation = validateCustomProvider(flat);
  if (!validation.valid) {
    throw new ImportRecordError('INVALID_CUSTOM_PROVIDER', validation.errors.join(' '), path);
  }
  for (const warning of validation.warnings || []) {
    warnings.push(issue('CUSTOM_METADATA_IGNORED', warning, path));
  }

  const models = buildCustomModels(provider, path);
  const base = buildCustomProviderRecord(flat);
  const now = new Date().toISOString();
  const record = {
    ...base,
    id: targetId,
    origin: 'custom',
    registryType: 'custom',
    lifecycle,
    integration: { status: integrationStatus },
    connection: { status: 'not-tested', lastTestedAt: null },
    modelSupport: { status: modelStatus, count: models.length, models },
    provenance: {
      source: provenanceSource,
      createdAt: provider.provenance?.createdAt || provider.createdAt || now,
      updatedAt: provider.provenance?.updatedAt || provider.updatedAt || now,
      ...(transactionId ? { importTransactionId: transactionId } : {}),
    },
    createdAt: provider.createdAt || provider.provenance?.createdAt || now,
    updatedAt: provider.updatedAt || provider.provenance?.updatedAt || now,
  };
  return record;
}

function buildDynamicModels(provider, path) {
  if (!Array.isArray(provider.models)) return [];
  return provider.models.map((model, index) => {
    const modelPath = `${path}.models[${index}]`;
    if (!isPlainObject(model) || typeof model.id !== 'string' || !model.id) {
      throw new ImportRecordError('MALFORMED_MODEL', 'Adopted model record is invalid', modelPath);
    }
    return {
      modelId: model.id,
      id: model.id,
      name: model.name || model.id,
      source: model.source || 'workspace-import',
      accessType: model.accessType || 'unknown',
      availability: model.availability || 'unknown',
      pricing: isPlainObject(model.pricing) ? clone(model.pricing) : null,
      contextLength: Number.isInteger(model.contextLength) ? model.contextLength : null,
    };
  });
}

function buildDynamicRecord(provider, targetId, path, transactionId) {
  if (provider.origin && provider.origin !== 'ecosystem') {
    throw new ImportRecordError('INVALID_CATEGORY', 'Adopted provider origin is invalid', `${path}.origin`);
  }
  const ecosystemId = provider.ecosystemId || provider.provenance?.ecosystemRecordId;
  if (!ecosystemId || typeof ecosystemId !== 'string') {
    throw new ImportRecordError('INVALID_ADOPTED_PROVIDER', 'Adopted provider requires an ecosystem id', `${path}.ecosystemId`);
  }
  const status = provider.status || 'active';
  if (!DYNAMIC_STATUSES.includes(status)) {
    throw new ImportRecordError('UNSUPPORTED_LIFECYCLE', 'Adopted provider status is unsupported', `${path}.status`);
  }
  const lifecycle = provider.lifecycle || 'unknown';
  if (!DYNAMIC_LIFECYCLES.includes(lifecycle)) {
    throw new ImportRecordError('UNSUPPORTED_LIFECYCLE', 'Adopted provider lifecycle is unsupported', `${path}.lifecycle`);
  }
  if (provider.integration?.status && provider.integration.status !== 'untested') {
    throw new ImportRecordError('UNSUPPORTED_RUNTIME_STATE', 'Connection test state cannot be imported', `${path}.integration.status`);
  }
  const adapterType = normalizeAdapterFormat(provider.integration?.adapterType || provider.integration?.format, `${path}.integration.adapterType`);
  if (provider.integration?.level && !DYNAMIC_INTEGRATION_LEVELS.includes(provider.integration.level)) {
    throw new ImportRecordError('UNSUPPORTED_INTEGRATION', 'Adopted integration level is unsupported', `${path}.integration.level`);
  }
  const accessType = provider.access?.type || 'unknown';
  if (!DYNAMIC_ACCESS_TYPES.includes(accessType)) {
    throw new ImportRecordError('INVALID_ADOPTED_PROVIDER', 'Adopted access type is unsupported', `${path}.access.type`);
  }
  const pricingStatus = provider.access?.pricingStatus || 'unknown';
  if (!DYNAMIC_PRICING_STATUSES.includes(pricingStatus)) {
    throw new ImportRecordError('INVALID_ADOPTED_PROVIDER', 'Adopted pricing status is unsupported', `${path}.access.pricingStatus`);
  }
  const adoptedVia = provider.provenance?.adoptedVia || 'workspace-import';
  if (!DYNAMIC_ADOPTED_VIA.includes(adoptedVia)) {
    throw new ImportRecordError('INVALID_PROVENANCE', 'Adopted provenance source is unsupported', `${path}.provenance.adoptedVia`);
  }

  const models = buildDynamicModels(provider, path);
  const integration = {
    level: adapterType ? 'adapter-ready'
      : provider.integration?.baseUrl ? 'configurable'
        : provider.website ? 'metadata-only' : 'unknown',
    adapterType,
    status: 'untested',
    baseUrl: provider.integration?.baseUrl || null,
    format: adapterType,
  };
  const capabilities = provider.capabilities || {};
  const access = {
    type: accessType,
    requiresApiKey: accessType === 'free' ? false : accessType === 'paid' ? true : null,
    pricingStatus,
  };
  const now = new Date().toISOString();
  const slug = SAFE_SLUG_RE.test(provider.slug || '') ? provider.slug : slugify(provider.name);
  return {
    _v: DYNAMIC_STORE_VERSION,
    id: targetId,
    slug,
    name: provider.name,
    origin: 'ecosystem',
    ecosystemId,
    status,
    lifecycle,
    adoptedAt: provider.adoptedAt || now,
    updatedAt: provider.updatedAt || now,
    discoveredAt: provider.discoveredAt || provider.provenance?.discoveredAt || now,
    website: provider.website || null,
    documentationUrl: provider.documentationUrl || null,
    logo: normalizedImportedLogo(provider.logo),
    source: {
      type: provider.source?.type || 'unknown',
      name: provider.source?.name || 'unknown',
      url: provider.source?.url || null,
      confidence: provider.source?.confidence || 'OBSERVED',
    },
    capabilities: {
      openaiCompatible: capabilities.openaiCompatible === true || adapterType === 'openai',
      anthropicCompatible: capabilities.anthropicCompatible === true || adapterType === 'anthropic',
      customBaseUrl: capabilities.customBaseUrl === true || !!integration.baseUrl,
      modelDiscovery: capabilities.modelDiscovery === true || models.length > 0,
    },
    access,
    integration,
    modelSupport: {
      status: models.length ? 'discovered' : 'unknown',
      count: models.length,
      lastUpdated: provider.updatedAt || now,
      models,
    },
    compatibilityNote: provider.compatibilityNote || null,
    provenance: {
      ecosystemRecordId: provider.provenance?.ecosystemRecordId || ecosystemId,
      discoveredAt: provider.provenance?.discoveredAt || provider.discoveredAt || now,
      adoptedVia,
      ...(transactionId ? { importTransactionId: transactionId } : {}),
    },
  };
}

function generateTargetId(kind, usedIds) {
  const prefix = kind === 'customProviders' ? 'cst:imported-' : 'dyn:imported-';
  for (let attempt = 1; attempt <= 1000; attempt++) {
    const candidate = `${prefix}${attempt}`;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
  }
  throw new ImportFailure('ID_GENERATION_COLLISION', 'Unable to generate a collision-free provider id');
}

function buildImportPlan(document, mode, mappings, customBefore, dynamicBefore, transactionId) {
  const customIds = new Set(customBefore.providers.map((p) => p.id).filter(Boolean));
  const dynamicIds = new Set(dynamicBefore.providers.map((p) => p.id).filter(Boolean));
  const curatedIds = new Set(PROVIDERS.map((p) => p.id).filter(Boolean));
  const usedIds = new Set([...customIds, ...dynamicIds, ...curatedIds]);
  const usedEcosystemIds = new Set(dynamicBefore.providers.map((p) => p.ecosystemId).filter(Boolean));
  const warnings = [];
  const errors = [];
  const plan = {
    custom: [],
    adopted: [],
    skipped: { customProviders: 0, adoptedProviders: 0, total: 0 },
    failed: { customProviders: 0, adoptedProviders: 0, total: 0 },
    errors,
    warnings,
  };

  const importList = (providers, category, existingIds, otherIds) => {
    const pathRoot = category === 'customProviders' ? 'workspace.customProviders' : 'workspace.adoptedProviders';
    providers.forEach((provider, index) => {
      const path = `${pathRoot}[${index}]`;
      const conflict = existingIds.has(provider.id) || otherIds.has(provider.id) || curatedIds.has(provider.id);
      if (mode === 'skip' && conflict) {
        const code = otherIds.has(provider.id) ? 'CROSS_CATEGORY_COLLISION' : 'DUPLICATE_PROVIDER';
        plan.skipped[category]++;
        warnings.push(issue(code, 'Existing provider preserved; import skipped', `${path}.id`));
        return;
      }
      try {
        const mapped = mappings[category][provider.id];
        const targetId = mode === 'copy' ? (mapped || generateTargetId(category, usedIds)) : provider.id;
        if (mode === 'copy') {
          if (mapped && usedIds.has(mapped)) {
            errors.push(issue('INVALID_ID_MAPPING', 'Copy mapping target collides with an existing provider', `${path}.id`));
            plan.failed[category]++;
            return;
          }
          usedIds.add(targetId);
        }
        if (category === 'adoptedProviders') {
          const ecosystemId = provider.ecosystemId || provider.provenance?.ecosystemRecordId;
          if (ecosystemId && usedEcosystemIds.has(ecosystemId)) {
            if (mode === 'skip') {
              plan.skipped[category]++;
              warnings.push(issue('DUPLICATE_ECOSYSTEM_ID', 'Existing adopted provider preserved; import skipped', `${path}.ecosystemId`));
              return;
            }
            errors.push(issue('DUPLICATE_ECOSYSTEM_ID', 'Adopted provider provenance already exists', `${path}.ecosystemId`));
            plan.failed[category]++;
            return;
          }
          if (ecosystemId) usedEcosystemIds.add(ecosystemId);
        }

        const record = category === 'customProviders'
          ? buildCustomRecord(provider, targetId, path, warnings, transactionId)
          : buildDynamicRecord(provider, targetId, path, transactionId);
        const finalErrors = [];
        if (category === 'customProviders') validateFinalCustomRecord(record, path, finalErrors);
        else validateFinalDynamicRecord(record, path, finalErrors);
        if (finalErrors.length) {
          errors.push(...finalErrors);
          plan.failed[category]++;
          return;
        }
        plan[category === 'customProviders' ? 'custom' : 'adopted'].push({
          originalId: provider.id,
          targetId,
          record,
          path,
        });
      } catch (error) {
        errors.push(issue(error.code || 'INVALID_PROVIDER', error.message || 'Provider record is invalid', error.path || path));
        plan.failed[category]++;
      }
    });
  };

  importList(document.workspace.customProviders, 'customProviders', customIds, dynamicIds);
  importList(document.workspace.adoptedProviders, 'adoptedProviders', dynamicIds, customIds);
  plan.skipped.total = plan.skipped.customProviders + plan.skipped.adoptedProviders;
  plan.failed.total = plan.failed.customProviders + plan.failed.adoptedProviders;
  return plan;
}

function emptyCounts() {
  return { customProviders: 0, adoptedProviders: 0, customModels: 0, adoptedModels: 0, totalModels: 0 };
}

function categoryResult(plan, category, overrides = {}) {
  const countKey = category === 'customProviders' ? 'custom' : 'adopted';
  return {
    status: overrides.status || (plan[countKey].length ? 'imported' : 'no-op'),
    imported: overrides.imported ?? plan[countKey].length,
    skipped: plan.skipped[category],
    failed: overrides.failed ?? plan.failed[category],
    attempted: !!overrides.attempted,
    compensated: !!overrides.compensated,
  };
}

function successResult(plan, mode, warnings, verification, transactionId) {
  const idMappings = { customProviders: {}, adoptedProviders: {} };
  for (const item of [...plan.custom, ...plan.adopted]) {
    const category = plan.custom.includes(item) ? 'customProviders' : 'adoptedProviders';
    // Skip mode keeps the original id, but the identity mapping is still the
    // evidence used by explicit removal for records created by this import.
    idMappings[category][item.originalId] = item.targetId;
  }
  const counts = emptyCounts();
  counts.customProviders = plan.custom.length;
  counts.adoptedProviders = plan.adopted.length;
  counts.customModels = plan.custom.reduce((n, item) => n + (item.record.modelSupport?.models?.length || 0), 0);
  counts.adoptedModels = plan.adopted.reduce((n, item) => n + (item.record.modelSupport?.models?.length || 0), 0);
  counts.totalModels = counts.customModels + counts.adoptedModels;
  return {
    ok: true,
    mode,
    transactionId: transactionId || null,
    imported: counts,
    skipped: { ...plan.skipped },
    failed: { ...plan.failed },
    idMappings,
    categories: {
      customProviders: categoryResult(plan, 'customProviders'),
      adoptedProviders: categoryResult(plan, 'adoptedProviders'),
    },
    verification,
    restored: { customProviders: false, adoptedProviders: false },
    warnings,
    errors: [],
  };
}

function failureResult({ mode = 'skip', plan = null, errors = [], warnings = [], categories = null, verification = {}, restored = null } = {}) {
  const emptyPlan = plan || {
    custom: [], adopted: [], skipped: { customProviders: 0, adoptedProviders: 0, total: 0 },
    failed: { customProviders: 0, adoptedProviders: 0, total: 0 },
  };
  const failed = categories
    ? {
      customProviders: categories.customProviders.failed,
      adoptedProviders: categories.adoptedProviders.failed,
      total: categories.customProviders.failed + categories.adoptedProviders.failed,
    }
    : (plan ? { ...plan.failed } : { customProviders: 0, adoptedProviders: 0, total: 0 });

  return {
    ok: false,
    mode,
    imported: emptyCounts(),
    skipped: plan ? { ...plan.skipped } : { customProviders: 0, adoptedProviders: 0, total: 0 },
    failed,
    idMappings: { customProviders: {}, adoptedProviders: {} },
    categories: categories || {
      customProviders: categoryResult(emptyPlan, 'customProviders', { status: 'not-attempted' }),
      adoptedProviders: categoryResult(emptyPlan, 'adoptedProviders', { status: 'not-attempted' }),
    },
    verification,
    restored: restored || { customProviders: false, adoptedProviders: false },
    warnings,
    errors,
  };
}

const defaultAdapters = {
  readCustomState: () => loadCustomProviderState(),
  writeCustomState: (state) => writeCustomProviderState(state),
  readDynamicState: () => loadDynamicProviders(),
  writeDynamicState: (state) => { saveDynamicProviders(clone(state)); return true; },
};

async function verifyStoredState(reader, expected, category, errors, verification) {
  try {
    const actual = await reader();
    const ok = deepEqual(actual, expected);
    verification[category] = ok;
    if (!ok) errors.push(issue('VERIFICATION_FAILED', `${category} verification failed after write`, category));
    return ok;
  } catch {
    verification[category] = false;
    errors.push(issue('VERIFICATION_FAILED', `${category} could not be re-read after write`, category));
    return false;
  }
}

async function restoreState(category, adapters, snapshot, errors, restored) {
  const reader = category === 'customProviders' ? adapters.readCustomState : adapters.readDynamicState;
  const writer = category === 'customProviders' ? adapters.writeCustomState : adapters.writeDynamicState;
  try {
    const ok = await writer(clone(snapshot));
    if (ok === false) throw new Error('writer reported failure');
    const actual = await reader();
    if (!deepEqual(actual, snapshot)) throw new Error('restored state did not verify');
    restored[category] = true;
  } catch {
    restored[category] = false;
    errors.push(issue('COMPENSATION_FAILED', `${category} could not be restored`, category));
  }
}

/**
 * Execute provider imports from an untrusted HTTP request. Returns a structured
 * result only; raw store contents, provider records and filesystem paths are
 * never included.
 */
// Serialize imports so two overlapping requests cannot both build a plan from
// the same whole-store snapshot. CRUD call sites are synchronous in the current
// stores; the pre-write conflict check below detects any change they made.
let importQueue = Promise.resolve();
function withImportLock(task) {
  const run = importQueue.then(task, task);
  importQueue = run.then(() => {}, () => {});
  return run;
}

function stateReader(category, adapters) {
  return category === 'customProviders' ? adapters.readCustomState : adapters.readDynamicState;
}

function stateNormalizer(category) {
  return category === 'customProviders' ? normalizeCustomState : normalizeDynamicState;
}

async function assertStoreUnchanged(category, adapters, snapshot) {
  const actual = stateNormalizer(category)(await stateReader(category, adapters)());
  if (!deepEqual(actual, snapshot)) {
    throw new ImportFailure('STATE_CONFLICT', `${category} changed while the import was running; retry the import`, category);
  }
}

// Never compensate over a state newer than our own write. If another writer
// changed the store while the import was failing, leave that state intact.
async function restoreOwnedState(category, adapters, snapshot, expected, errors, restored) {
  const reader = stateReader(category, adapters);
  let actual;
  try {
    actual = stateNormalizer(category)(await reader());
  } catch {
    restored[category] = false;
    errors.push(issue('COMPENSATION_FAILED', `${category} could not be re-read before compensation`, category));
    return;
  }
  // If the store already matches the pre-import snapshot, no destructive
  // rollback is needed. This covers both a writer that never completed and a
  // verification read that failed without persisting our intended state.
  if (deepEqual(actual, snapshot)) {
    restored[category] = true;
    return;
  }
  if (expected === undefined || !deepEqual(actual, expected)) {
    // Only overwrite state that is exactly the write we attempted. Anything
    // else may belong to a newer writer and must be left intact.
    restored[category] = false;
    errors.push(issue('COMPENSATION_SKIPPED_CONFLICT', `${category} changed after the failed write; it was not overwritten`, category));
    return;
  }
  await restoreState(category, adapters, snapshot, errors, restored);
}

/**
 * Execute provider imports from an untrusted HTTP request. Returns a structured
 * result only; raw store contents, provider records and filesystem paths are
 * never included.
 */
export async function executeProviderImport(request, options = {}) {
  const validation = validateRequestShape(request);
  if (!validation.ok) {
    return {
      ...failureResult({
        errors: validation.errors,
        warnings: validation.warnings,
        mode: validation.mode,
      }),
      httpStatus: 400,
    };
  }

  const adapters = { ...defaultAdapters, ...(options.adapters || {}) };
  const runImport = async () => {
    try {
      const customBefore = normalizeCustomState(await adapters.readCustomState());
      const dynamicBefore = normalizeDynamicState(await adapters.readDynamicState());
      const plan = buildImportPlan(validation.parsed.document, validation.mode, validation.mappings, customBefore, dynamicBefore, validation.transactionId);
      const categories = {
        customProviders: categoryResult(plan, 'customProviders', { status: 'not-attempted', imported: 0 }),
        adoptedProviders: categoryResult(plan, 'adoptedProviders', { status: 'not-attempted', imported: 0 }),
      };
      if (plan.errors.length) {
        return {
          ...failureResult({ mode: validation.mode, plan, errors: plan.errors, warnings: validation.warnings, categories }),
          httpStatus: 400,
        };
      }

      const customFinal = clone(customBefore);
      const dynamicFinal = clone(dynamicBefore);
      for (const item of plan.custom) customFinal.providers.push(item.record);
      for (const item of plan.adopted) dynamicFinal.providers.push(item.record);

      const capacityErrors = [];
      if (customFinal.providers.length > MAX_CUSTOM_PROVIDERS) capacityErrors.push(issue('STORE_LIMIT_EXCEEDED', 'Custom provider store limit exceeded', 'customProviders'));
      if (dynamicFinal.providers.length > MAX_DYNAMIC_PROVIDERS) capacityErrors.push(issue('STORE_LIMIT_EXCEEDED', 'Dynamic provider store limit exceeded', 'adoptedProviders'));
      if (capacityErrors.length) {
        return {
          ...failureResult({ mode: validation.mode, plan, errors: capacityErrors, warnings: validation.warnings, categories }),
          httpStatus: 400,
        };
      }

      if (!plan.custom.length && !plan.adopted.length) {
        return {
          ...successResult(plan, validation.mode, validation.warnings, { customProviders: true, adoptedProviders: true }, validation.transactionId),
          httpStatus: 200,
        };
      }

      const attempted = [];
      const writtenExpected = {};
      const verification = { customProviders: null, adoptedProviders: null };
      const restored = { customProviders: false, adoptedProviders: false };
      try {
        if (plan.custom.length) {
          await assertStoreUnchanged('customProviders', adapters, customBefore);
          attempted.push('customProviders');
          const written = await adapters.writeCustomState(clone(customFinal));
          if (written === false) throw new ImportFailure('CUSTOM_WRITE_FAILED', 'Custom provider store write failed');
          writtenExpected.customProviders = customFinal;
        }
        if (plan.adopted.length) {
          await assertStoreUnchanged('adoptedProviders', adapters, dynamicBefore);
          attempted.push('adoptedProviders');
          const written = await adapters.writeDynamicState(clone(dynamicFinal));
          if (written === false) throw new ImportFailure('DYNAMIC_WRITE_FAILED', 'Adopted provider store write failed');
          writtenExpected.adoptedProviders = dynamicFinal;
        }

        if (plan.custom.length) await verifyStoredState(adapters.readCustomState, customFinal, 'customProviders', [], verification);
        if (plan.adopted.length) await verifyStoredState(adapters.readDynamicState, dynamicFinal, 'adoptedProviders', [], verification);
        const verificationErrors = [];
        if (verification.customProviders !== true && plan.custom.length) verificationErrors.push(issue('VERIFICATION_FAILED', 'Custom provider verification failed', 'customProviders'));
        if (verification.adoptedProviders !== true && plan.adopted.length) verificationErrors.push(issue('VERIFICATION_FAILED', 'Adopted provider verification failed', 'adoptedProviders'));
        if (verificationErrors.length) throw new ImportFailure('VERIFICATION_FAILED', 'Persisted provider records did not verify');

        return {
          ...successResult(plan, validation.mode, validation.warnings, verification, validation.transactionId),
          httpStatus: 200,
        };
      } catch (failure) {
        const errors = [issue(failure.code || 'PERSISTENCE_FAILED', failure.message || 'Provider import failed', failure.path || 'root')];
        const compensationErrors = [];
        for (const category of [...attempted].reverse()) {
          const snapshot = category === 'customProviders' ? customBefore : dynamicBefore;
          await restoreOwnedState(category, adapters, snapshot, writtenExpected[category], compensationErrors, restored);
        }
        errors.push(...compensationErrors);
        const failedCategory = (category, countKey) => {
          const attemptedHere = attempted.includes(category);
          return categoryResult(plan, category, {
            status: !attemptedHere ? 'not-attempted' : (restored[category] ? 'compensated' : 'failed'),
            imported: 0,
            failed: plan[countKey].length,
            attempted: attemptedHere,
            compensated: restored[category],
          });
        };
        const failedCategories = {
          customProviders: failedCategory('customProviders', 'custom'),
          adoptedProviders: failedCategory('adoptedProviders', 'adopted'),
        };
        return {
          ...failureResult({
            mode: validation.mode,
            plan,
            errors,
            warnings: validation.warnings,
            categories: failedCategories,
            verification,
            restored,
          }),
          httpStatus: failure.code === 'STATE_CONFLICT' ? 409 : 500,
        };
      }
    } catch (error) {
      return {
        ...failureResult({
          mode: validation.mode,
          errors: [issue('INTERNAL_ERROR', 'Provider import could not be completed')],
          warnings: validation.warnings,
        }),
        httpStatus: 500,
      };
    }
  };

  return withImportLock(runImport);
}

/**
 * Remove only provider records that were created by a specific import
 * transaction. IDs alone are not sufficient authority: every record must still
 * carry the transaction marker written by executeProviderImport. Records that
 * are missing or unmarked are reported as skipped, never deleted.
 */
async function rollbackProviderImportUnlocked(request, options = {}) {
  const errors = [];
  if (!isPlainObject(request)) {
    return {
      ok: false, httpStatus: 400, transactionId: null,
      deleted: { customProviders: 0, adoptedProviders: 0 },
      skipped: { customNotFound: 0, customNotOwned: 0, adoptedNotFound: 0, adoptedNotOwned: 0 },
      errors: [issue('INVALID_REQUEST', 'Request body must be a JSON object')],
    };
  }
  for (const key of Object.keys(request)) {
    if (!ROLLBACK_FIELDS.includes(key)) errors.push(issue('UNEXPECTED_FIELD', 'Unexpected rollback field', `root.${key}`));
  }
  const transactionId = request.transactionId;
  if (typeof transactionId !== 'string' || !SAFE_TX_RE.test(transactionId)) {
    errors.push(issue('INVALID_TRANSACTION_ID', 'Transaction id is unsupported', 'transactionId'));
  }

  const readIds = (value, field) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value) || value.length > MAX_ID_MAPPINGS) {
      errors.push(issue('INVALID_ID_LIST', 'Provider id list is invalid or too large', field));
      return [];
    }
    const out = [];
    for (const [index, id] of value.entries()) {
      if (typeof id !== 'string' || !SAFE_REF_RE.test(id)) {
        errors.push(issue('INVALID_ID', 'Provider id is invalid', `${field}[${index}]`));
        continue;
      }
      if (!out.includes(id)) out.push(id);
    }
    return out;
  };
  const customIds = readIds(request.customIds, 'customIds');
  const adoptedIds = readIds(request.adoptedIds, 'adoptedIds');

  const skipped = { customNotFound: 0, customNotOwned: 0, adoptedNotFound: 0, adoptedNotOwned: 0 };
  const deleted = { customProviders: 0, adoptedProviders: 0 };
  if (errors.length) {
    return { ok: false, httpStatus: 400, transactionId, deleted, skipped, errors };
  }

  const adapters = { ...defaultAdapters, ...(options.adapters || {}) };
  const deleteCustom = options.deleteCustomProvider || ((id) => deleteCustomProvider(id).success === true);
  const deleteDynamic = options.deleteDynamicProvider || ((id) => removeDynamicProviderRecord(id) === true);

  try {
    const customBefore = normalizeCustomState(await adapters.readCustomState());
    const dynamicBefore = normalizeDynamicState(await adapters.readDynamicState());
    const customById = new Map(customBefore.providers.map((record) => [record.id, record]));
    const dynamicById = new Map(dynamicBefore.providers.map((record) => [record.id, record]));
    const ownedCustom = customIds.filter((id) => {
      const record = customById.get(id);
      if (!record) { skipped.customNotFound++; return false; }
      if (record.provenance?.importTransactionId !== transactionId) { skipped.customNotOwned++; return false; }
      return true;
    });
    const ownedDynamic = adoptedIds.filter((id) => {
      const record = dynamicById.get(id);
      if (!record) { skipped.adoptedNotFound++; return false; }
      if (record.provenance?.importTransactionId !== transactionId) { skipped.adoptedNotOwned++; return false; }
      return true;
    });

    // Re-read immediately before deletion so a record changed after the plan
    // cannot be removed on the strength of a stale ownership check.
    const customFresh = new Map(normalizeCustomState(await adapters.readCustomState()).providers.map((record) => [record.id, record]));
    const dynamicFresh = new Map(normalizeDynamicState(await adapters.readDynamicState()).providers.map((record) => [record.id, record]));
    const stillOwned = (map, id, missingCode, unownedCode) => {
      const record = map.get(id);
      if (!record) { skipped[missingCode]++; return false; }
      if (record.provenance?.importTransactionId !== transactionId) { skipped[unownedCode]++; return false; }
      return true;
    };

    const cleanupErrors = [];
    const attemptedCustom = [];
    const attemptedDynamic = [];
    for (const id of ownedCustom) {
      if (!stillOwned(customFresh, id, 'customNotFound', 'customNotOwned')) continue;
      attemptedCustom.push(id);
      try { if (await deleteCustom(id) === true) deleted.customProviders++; else cleanupErrors.push(issue('DELETE_FAILED', 'Custom provider could not be removed', id)); }
      catch { cleanupErrors.push(issue('DELETE_FAILED', 'Custom provider could not be removed', id)); }
    }
    for (const id of ownedDynamic) {
      if (!stillOwned(dynamicFresh, id, 'adoptedNotFound', 'adoptedNotOwned')) continue;
      attemptedDynamic.push(id);
      try { if (await deleteDynamic(id) === true) deleted.adoptedProviders++; else cleanupErrors.push(issue('DELETE_FAILED', 'Adopted provider could not be removed', id)); }
      catch { cleanupErrors.push(issue('DELETE_FAILED', 'Adopted provider could not be removed', id)); }
    }

    const customAfter = normalizeCustomState(await adapters.readCustomState());
    const dynamicAfter = normalizeDynamicState(await adapters.readDynamicState());
    const remainingCustom = new Set(customAfter.providers.map((record) => record.id));
    const remainingDynamic = new Set(dynamicAfter.providers.map((record) => record.id));
    for (const id of attemptedCustom) {
      if (remainingCustom.has(id) && !cleanupErrors.some((entry) => entry.path === id)) {
        cleanupErrors.push(issue('VERIFICATION_FAILED', 'Custom provider removal did not verify', id));
      }
    }
    for (const id of attemptedDynamic) {
      if (remainingDynamic.has(id) && !cleanupErrors.some((entry) => entry.path === id)) {
        cleanupErrors.push(issue('VERIFICATION_FAILED', 'Adopted provider removal did not verify', id));
      }
    }

    const verification = {
      customProviders: attemptedCustom.every((id) => !remainingCustom.has(id)),
      adoptedProviders: attemptedDynamic.every((id) => !remainingDynamic.has(id)),
    };
    const ok = cleanupErrors.length === 0 && verification.customProviders && verification.adoptedProviders;
    return {
      ok, httpStatus: ok ? 200 : 500, transactionId, deleted, skipped,
      errors: cleanupErrors, warnings: [], verification,
    };
  } catch {
    return {
      ok: false, httpStatus: 500, transactionId, deleted, skipped,
      errors: [issue('INTERNAL_ERROR', 'Provider import rollback could not be completed')],
    };
  }
}

/**
 * Public rollback entry point. Removal is serialized with provider imports so
 * overlapping operations cannot read the same ownership snapshot.
 */
export async function rollbackProviderImport(request, options = {}) {
  return withImportLock(() => rollbackProviderImportUnlocked(request, options));
}

export default executeProviderImport;
