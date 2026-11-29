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
import { buildCustomProviderRecord, validateCustomProvider } from './custom/customProviderService.js';
import { loadCustomProviderState, writeCustomProviderState } from './custom/customProviderStore.js';
import { loadDynamicProviders, saveDynamicProviders } from './dynamic/dynamicProviderStore.js';

export const PROVIDER_IMPORT_LIMIT_BYTES = 5 * 1024 * 1024;
export const PROVIDER_IMPORT_LIMIT_CHARS = 5_000_000;

const CUSTOM_STORE_VERSION = '2.1.0';
const DYNAMIC_STORE_VERSION = '1.8.0';
const MAX_CUSTOM_PROVIDERS = 200;
const MAX_DYNAMIC_PROVIDERS = 500;
const MAX_ID_MAPPINGS = 700;
const MAX_IMPORT_DEPTH = 16;

const REQUEST_FIELDS = ['backup', 'mode', 'idMappings'];
const MAPPING_FIELDS = ['customProviders', 'adoptedProviders'];
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECRET_FIELD_RE = /(api[_-]?key|key|token|secret|password|passwd|credential|authorization|auth|session)/i;
const EXECUTABLE_SCHEME_RE = /^(javascript|data|file|blob):/i;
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
const CUSTOM_LOGO_FIELDS = ['url', 'source', 'status'];
const CUSTOM_INTEGRATION_RECORD_FIELDS = ['status'];
const CUSTOM_CONNECTION_FIELDS = ['status', 'lastTestedAt'];
const CUSTOM_PROVENANCE_RECORD_FIELDS = ['source', 'createdAt', 'updatedAt'];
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
const DYNAMIC_LOGO_FIELDS = ['url', 'source', 'status'];
const DYNAMIC_SOURCE_FIELDS = ['type', 'name', 'url', 'confidence'];
const DYNAMIC_CAPABILITY_FIELDS = ['openaiCompatible', 'anthropicCompatible', 'customBaseUrl', 'modelDiscovery'];
const DYNAMIC_ACCESS_FIELDS = ['type', 'requiresApiKey', 'pricingStatus'];
const DYNAMIC_INTEGRATION_RECORD_FIELDS = ['level', 'adapterType', 'status', 'baseUrl', 'format'];
const DYNAMIC_PROVENANCE_FIELDS = ['ecosystemRecordId', 'discoveredAt', 'adoptedVia'];
const DYNAMIC_MODEL_SUPPORT_FIELDS = ['status', 'count', 'lastUpdated', 'models'];
const DYNAMIC_MODEL_FIELDS = ['modelId', 'id', 'name', 'source', 'accessType', 'availability', 'pricing', 'contextLength'];

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const clone = (value) => JSON.parse(JSON.stringify(value));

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
    if (EXECUTABLE_SCHEME_RE.test(value) || credentialBearingUrl(value)) {
      errors.push(issue('UNSAFE_URL', 'Executable or credential-bearing URL detected', path));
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
    return { ok: false, errors, warnings: [], mode, mappings, parsed: null };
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

  return { ok: errors.length === 0, errors, warnings, mode, mappings, parsed };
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
    if (EXECUTABLE_SCHEME_RE.test(value) || credentialBearingUrl(value)) {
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
  if (record.logo?.url && String(record.logo.url).startsWith('data:')) {
    errors.push(issue('BASE64_LOGO_REJECTED', 'Base64 logo data is not persisted', `${path}.logo.url`));
  }
  if (record.api?.baseUrl) {
    try {
      const url = new URL(record.api.baseUrl);
      if (url.protocol !== 'https:') errors.push(issue('UNSAFE_URL', 'Stored custom base URL must use HTTPS', `${path}.api.baseUrl`));
    } catch {
      errors.push(issue('UNSAFE_URL', 'Stored custom base URL is invalid', `${path}.api.baseUrl`));
    }
  }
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
  if (record.logo?.url && String(record.logo.url).startsWith('data:')) {
    errors.push(issue('BASE64_LOGO_REJECTED', 'Base64 logo data is not persisted', `${path}.logo.url`));
  }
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

function buildCustomRecord(provider, targetId, path, warnings) {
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

function buildDynamicRecord(provider, targetId, path) {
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
    logo: { url: null, source: 'fallback', status: 'none' },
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

function buildImportPlan(document, mode, mappings, customBefore, dynamicBefore) {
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
          ? buildCustomRecord(provider, targetId, path, warnings)
          : buildDynamicRecord(provider, targetId, path);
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

function successResult(plan, mode, warnings, verification) {
  const idMappings = { customProviders: {}, adoptedProviders: {} };
  for (const item of [...plan.custom, ...plan.adopted]) {
    const category = plan.custom.includes(item) ? 'customProviders' : 'adoptedProviders';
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
  try {
    const customBefore = normalizeCustomState(await adapters.readCustomState());
    const dynamicBefore = normalizeDynamicState(await adapters.readDynamicState());
    const plan = buildImportPlan(validation.parsed.document, validation.mode, validation.mappings, customBefore, dynamicBefore);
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
        ...successResult(plan, validation.mode, validation.warnings, { customProviders: true, adoptedProviders: true }),
        httpStatus: 200,
      };
    }

    const attempted = [];
    const verification = { customProviders: null, adoptedProviders: null };
    const restored = { customProviders: false, adoptedProviders: false };
    try {
      if (plan.custom.length) {
        attempted.push('customProviders');
        const written = await adapters.writeCustomState(clone(customFinal));
        if (written === false) throw new ImportFailure('CUSTOM_WRITE_FAILED', 'Custom provider store write failed');
      }
      if (plan.adopted.length) {
        attempted.push('adoptedProviders');
        const written = await adapters.writeDynamicState(clone(dynamicFinal));
        if (written === false) throw new ImportFailure('DYNAMIC_WRITE_FAILED', 'Adopted provider store write failed');
      }

      if (plan.custom.length) await verifyStoredState(adapters.readCustomState, customFinal, 'customProviders', [], verification);
      if (plan.adopted.length) await verifyStoredState(adapters.readDynamicState, dynamicFinal, 'adoptedProviders', [], verification);
      const verificationErrors = [];
      if (verification.customProviders !== true && plan.custom.length) verificationErrors.push(issue('VERIFICATION_FAILED', 'Custom provider verification failed', 'customProviders'));
      if (verification.adoptedProviders !== true && plan.adopted.length) verificationErrors.push(issue('VERIFICATION_FAILED', 'Adopted provider verification failed', 'adoptedProviders'));
      if (verificationErrors.length) throw new ImportFailure('VERIFICATION_FAILED', 'Persisted provider records did not verify');

      return {
        ...successResult(plan, validation.mode, validation.warnings, verification),
        httpStatus: 200,
      };
    } catch (failure) {
      const errors = [issue(failure.code || 'PERSISTENCE_FAILED', failure.message || 'Provider import failed', failure.path || 'root')];
      const compensationErrors = [];
      for (const category of [...attempted].reverse()) {
        const snapshot = category === 'customProviders' ? customBefore : dynamicBefore;
        await restoreState(category, adapters, snapshot, compensationErrors, restored);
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
        httpStatus: 500,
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
}

export default executeProviderImport;
