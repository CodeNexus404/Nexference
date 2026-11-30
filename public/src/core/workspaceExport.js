// Workspace Export (Phase 2) — read-only, file-based backup of browser-local
// workspace data. This module is deliberately pure: it never reads localStorage,
// calls the network, writes files, or touches the protected Claude configuration
// pipeline. Callers pass in already-collected provider/profile/gateway data.
//
// Every field in the output is chosen by an explicit allowlist. Secret-shaped
// field names are rejected at every nesting level, and a final sanitizer pass
// removes any unsafe key before the document is returned.

import { APP_VERSION, validateProfile } from './profilePortability.js';

export const WORKSPACE_BACKUP_KIND = 'nexference-workspace-backup';
export const WORKSPACE_SCHEMA_VERSION = 1;

const MAX_CUSTOM_PROVIDERS = 200;
const MAX_ADOPTED_PROVIDERS = 500;
const MAX_MODELS_PER_PROVIDER = 5000;
const MAX_PROFILES = 200;
const MAX_TEXT = 1000;
const MAX_DESCRIPTION = 2000;
const MAX_URL = 2000;
const MAX_EXCLUSIONS_IN_FILE = 20;

const DANGEROUS_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
// Deliberately broad: names containing key/token/secret/password/authorization/
// credential/auth/session are never copied into an export.
const SECRET_FIELD_RE = /(api[_-]?key|key|token|secret|password|passwd|credential|authorization|auth|session)/i;
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/;
// Model ids from discovery can contain spaces, parentheses and context-window
// suffixes (e.g. "MiniMax: MiniMax M3 (batch)", "claude-fable-5.1[1m]").
const SAFE_MODEL_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._:\/ @()\[\]-]{0,199}$/;
const CONTROL_OR_MARKUP_RE = /[\u0000-\u001F<>\\]/;
// Mirrors the upload endpoint and custom provider service allowlist. Only these
// image data URLs are portable; arbitrary `data:` payloads remain rejected.
const SAFE_DATA_IMAGE_RE = /^data:image\/(?:svg\+xml|png|x-icon|ico|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
const MAX_LOGO_URL = 700000;
const LOGO_MODE_ALIASES = {
  website: 'website', url: 'website', favicon: 'website', 'fetch-from-url': 'website',
  file: 'file', upload: 'file', 'upload-file': 'file',
  initials: 'initials', generated: 'initials', auto: 'initials',
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isSafeValue = (v) => typeof v === 'string' ? v.trim().length > 0
  : typeof v === 'number' ? Number.isFinite(v)
    : !!v && typeof v === 'object';

function safeText(value, { max = MAX_TEXT, required = false } = {}) {
  if (value === null || value === undefined || value === '') return required ? undefined : null;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return required ? undefined : null;
  if (text.length > max || CONTROL_OR_MARKUP_RE.test(text)) return undefined;
  return text;
}

function safeRef(value, { model = false } = {}) {
  const text = safeText(value, { max: model ? 200 : 120, required: true });
  if (!text) return undefined;
  return (model ? SAFE_MODEL_REF_RE : SAFE_REF_RE).test(text) ? text : undefined;
}

function safeBool(value) {
  return typeof value === 'boolean' ? value : undefined;
}

function safeCount(value) {
  return Number.isInteger(value) && value >= 0 ? value : undefined;
}

function safeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function safeTimestamp(value) {
  if (!value) return null;
  const text = safeText(value, { max: 40 });
  if (!text) return undefined;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function safeUrl(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_URL) return undefined;
  // Reject absolute filesystem paths and markup before URL parsing.
  if (CONTROL_OR_MARKUP_RE.test(value)) return undefined;
  let url;
  try { url = new URL(value); } catch { return undefined; }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return undefined;
  // A credential-bearing URL is never portable or safe to hand to another user.
  if (url.username || url.password) return undefined;
  for (const name of url.searchParams.keys()) {
    if (SECRET_FIELD_RE.test(name)) return undefined;
  }
  return url.href;
}

function safeLogoUrl(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > MAX_LOGO_URL || CONTROL_OR_MARKUP_RE.test(value)) return undefined;
  if (SAFE_DATA_IMAGE_RE.test(value)) return value;
  return safeUrl(value);
}

function normalizeLogoMode(value, source, label, issues) {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (raw && LOGO_MODE_ALIASES[raw]) return LOGO_MODE_ALIASES[raw];
  if (raw) issues.push(`${label}: unsupported logo setting omitted; fetch from URL will be used`);
  // Older records have no explicit mode. Derive the user's choice from the
  // persisted source where possible, and default to fetch-from-URL so a logo
  // remains portable to another browser or device.
  const fromSource = typeof source === 'string' ? source.trim().toLowerCase() : '';
  if (fromSource === 'upload') return 'file';
  if (fromSource === 'generated' || fromSource === 'fallback') return 'initials';
  return 'website';
}

function normalizeLogoSource(mode, value) {
  const explicit = safeText(value, { max: 40 });
  const lower = explicit ? explicit.toLowerCase() : '';
  // `keep` is an edit action, not a persisted logo source. Export it as the
  // portable default so the JSON has one of the three supported choices.
  if (lower && lower !== 'keep' && lower !== 'current') {
    if (mode === 'file') return 'upload';
    if (mode === 'initials') return 'generated';
    return explicit;
  }
  if (mode === 'file') return 'upload';
  if (mode === 'initials') return 'generated';
  return 'website';
}

function sanitizeLogoSetting(raw, label, issues) {
  if (typeof raw === 'string') {
    const url = safeLogoUrl(raw);
    if (url === undefined) issues.push(`${label}: unsafe logo URL omitted; fetch from URL will be used`);
    return {
      mode: 'website',
      url: url || null,
      source: 'website',
      status: url ? 'resolved' : 'none',
    };
  }
  if (!isPlainObject(raw)) {
    return { mode: 'website', url: null, source: 'website', status: 'none' };
  }
  const mode = normalizeLogoMode(raw.mode ?? raw.setting ?? raw.logoMode, raw.source, label, issues);
  const url = safeLogoUrl(raw.url);
  if (url === undefined) issues.push(`${label}: unsafe logo URL omitted; fetch from URL will be used`);
  const source = normalizeLogoSource(mode, raw.source);
  const status = safeText(raw.status, { max: 40 }) || (url ? 'resolved' : mode === 'initials' ? 'available' : 'none');
  return { mode, url: url || null, source, status };
}

// Walk raw inputs (including arrays and nested objects) and explain why a
// field was omitted. JSON.parse can create own keys named __proto__ etc., so
// Object.keys() is used instead of property access.
function collectUnsafe(value, prefix, issues) {
  const seen = new WeakSet();
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    for (const key of Object.keys(node)) {
      const label = path ? `${path}.${key}` : key;
      if (DANGEROUS_KEYS.has(key)) {
        issues.push(`Dangerous key rejected: ${label}`);
      } else if (SECRET_FIELD_RE.test(key) && isSafeValue(node[key])) {
        issues.push(`Secret-shaped field rejected: ${label}`);
      }
      walk(node[key], label);
    }
  };
  walk(value, prefix || '');
}

// A record carrying prototype-pollution keys is dropped wholesale rather than
// partially sanitised; secret-shaped fields can be omitted field-by-field.
function hasDangerousKey(value) {
  const seen = new WeakSet();
  const walk = (node) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return false;
    seen.add(node);
    for (const key of Object.keys(node)) {
      if (DANGEROUS_KEYS.has(key) || walk(node[key])) return true;
    }
    return false;
  };
  return walk(value);
}

function pickNested(input, spec) {
  if (!isPlainObject(input)) return null;
  const out = {};
  for (const [key, reader] of Object.entries(spec)) {
    const value = reader(input);
    if (value !== undefined && value !== null) out[key] = value;
  }
  return Object.keys(out).length ? out : null;
}

function sanitizePricing(raw) {
  if (!isPlainObject(raw)) return null;
  return pickNested(raw, {
    input: (o) => safeNumber(o.input),
    output: (o) => safeNumber(o.output),
  });
}

function sanitizeModels(rawModels, providerId, issues, { custom = false } = {}) {
  if (!Array.isArray(rawModels)) {
    issues.push(`${providerId}: model list omitted (unexpected shape)`);
    return [];
  }
  const models = [];
  for (const raw of rawModels.slice(0, MAX_MODELS_PER_PROVIDER)) {
    if (!isPlainObject(raw)) {
      issues.push(`${providerId}: malformed model omitted`);
      continue;
    }
    collectUnsafe(raw, `${providerId} model`, issues);
    if (hasDangerousKey(raw)) {
      issues.push(`${providerId}: dangerous key rejected, model omitted`);
      continue;
    }
    const id = safeRef(raw.id ?? raw.modelId ?? raw.name, { model: true });
    if (!id) {
      issues.push(`${providerId}: model without a valid id omitted`);
      continue;
    }
    const model = { id };
    const name = safeText(raw.name, { max: 200 });
    if (name) model.name = name;
    else model.name = id;
    const source = safeText(raw.source, { max: 120 });
    if (source) model.source = source;
    const api = safeText(raw.api, { max: 60 });
    if (api) model.api = api;
    const accessType = safeText(raw.accessType, { max: 60 });
    if (accessType) model.accessType = accessType;
    const availability = safeText(raw.availability, { max: 60 });
    if (availability) model.availability = availability;
    const contextLength = safeCount(raw.contextLength ?? raw.context_length);
    if (contextLength !== undefined) model.contextLength = contextLength;
    const pricing = sanitizePricing(raw.pricing);
    if (pricing) model.pricing = pricing;
    if (custom) {
      const toolCalling = safeBool(raw.supports_tool_calling ?? raw.supportsToolCalling);
      if (toolCalling !== undefined) model.supportsToolCalling = toolCalling;
      const imageGeneration = safeBool(raw.supports_image_generation ?? raw.supportsImageGeneration);
      if (imageGeneration !== undefined) model.supportsImageGeneration = imageGeneration;
    }
    models.push(model);
  }
  if (rawModels.length > MAX_MODELS_PER_PROVIDER) {
    issues.push(`${providerId}: model list truncated to ${MAX_MODELS_PER_PROVIDER}`);
  }
  return models;
}

function sanitizeCustomProvider(raw, modelsById, issues) {
  if (!isPlainObject(raw)) {
    issues.push('custom provider: malformed record omitted');
    return null;
  }
  collectUnsafe(raw, 'custom provider', issues);
  if (hasDangerousKey(raw)) {
    issues.push('custom provider: dangerous key rejected, record omitted');
    return null;
  }
  const id = safeRef(raw.id);
  if (!id) {
    issues.push('custom provider: missing or invalid id omitted');
    return null;
  }
  const label = `custom provider ${id}`;
  const name = safeText(raw.name, { max: 100, required: true });
  if (!name) {
    issues.push(`${label}: missing or invalid name omitted`);
    return null;
  }
  const out = { id, name };
  const origin = safeText(raw.origin, { max: 40 });
  if (origin) out.origin = origin;
  const registryType = safeText(raw.registryType, { max: 40 });
  if (registryType) out.registryType = registryType;
  const sub = safeText(raw.sub, { max: 120 });
  if (sub) out.sub = sub;
  const website = safeUrl(raw.website);
  if (website) out.website = website;
  const baseUrl = safeUrl(raw.baseUrl);
  if (baseUrl) out.baseUrl = baseUrl;
  // Custom-provider list responses flatten `logo` to a display URL and carry
  // the explicit setting in `logoSettings`. Direct callers may pass `logo`
  // as the full object, so both shapes are accepted.
  out.logo = sanitizeLogoSetting(raw.logoSettings ?? raw.logo, label, issues);
  const description = safeText(raw.desc ?? raw.description, { max: MAX_DESCRIPTION });
  if (description) out.description = description;
  const format = safeText(raw.format, { max: 40 });
  if (format) out.format = format;
  for (const field of ['lifecycle', 'status', 'integration', 'connection']) {
    const value = safeText(raw[field], { max: 60 });
    if (value) out[field] = value;
  }
  if (typeof raw.modelSupport === 'string') {
    const status = safeText(raw.modelSupport, { max: 60 });
    if (status) out.modelSupportStatus = status;
  }
  const provenance = pickNested(raw.provenance, {
    source: (o) => safeText(o.source, { max: 80 }),
    createdAt: (o) => safeTimestamp(o.createdAt),
    updatedAt: (o) => safeTimestamp(o.updatedAt),
  });
  if (provenance) out.provenance = provenance;
  for (const field of ['createdAt', 'updatedAt']) {
    const value = safeTimestamp(raw[field]);
    if (value) out[field] = value;
  }
  const hasCustomUrl = safeBool(raw.hasCustomUrl);
  if (hasCustomUrl !== undefined) out.hasCustomUrl = hasCustomUrl;
  const claudeCode = safeBool(raw.claudeCode);
  if (claudeCode !== undefined) out.claudeCode = claudeCode;

  if (Object.prototype.hasOwnProperty.call(modelsById, id)) {
    out.models = sanitizeModels(modelsById[id], id, issues, { custom: true });
    out.modelCount = out.models.length;
  } else {
    const count = safeCount(raw.modelCount);
    if (count !== undefined) out.modelCount = count;
  }
  return out;
}

function sanitizeAdoptedProvider(raw, modelsById, issues) {
  if (!isPlainObject(raw)) {
    issues.push('adopted provider: malformed record omitted');
    return null;
  }
  collectUnsafe(raw, 'adopted provider', issues);
  if (hasDangerousKey(raw)) {
    issues.push('adopted provider: dangerous key rejected, record omitted');
    return null;
  }
  const id = safeRef(raw.id);
  if (!id) {
    issues.push('adopted provider: missing or invalid id omitted');
    return null;
  }
  const label = `adopted provider ${id}`;
  const name = safeText(raw.name, { max: 100, required: true });
  if (!name) {
    issues.push(`${label}: missing or invalid name omitted`);
    return null;
  }
  const out = { id, name };
  for (const field of ['slug', 'origin', 'ecosystemId', 'status', 'lifecycle']) {
    const value = safeText(raw[field], { max: 120 });
    if (value) out[field] = value;
  }
  for (const field of ['adoptedAt', 'updatedAt', 'discoveredAt']) {
    const value = safeTimestamp(raw[field]);
    if (value) out[field] = value;
  }
  const website = safeUrl(raw.website);
  if (website) out.website = website;
  const documentationUrl = safeUrl(raw.documentationUrl);
  if (documentationUrl) out.documentationUrl = documentationUrl;
  out.logo = sanitizeLogoSetting(raw.logo, label, issues);

  const source = pickNested(raw.source, {
    type: (o) => safeText(o.type, { max: 80 }),
    name: (o) => safeText(o.name, { max: 120 }),
    url: (o) => safeUrl(o.url),
    confidence: (o) => safeText(o.confidence, { max: 60 }),
  });
  if (source) out.source = source;
  const capabilities = pickNested(raw.capabilities, {
    openaiCompatible: (o) => safeBool(o.openaiCompatible),
    anthropicCompatible: (o) => safeBool(o.anthropicCompatible),
    customBaseUrl: (o) => safeBool(o.customBaseUrl),
    modelDiscovery: (o) => safeBool(o.modelDiscovery),
  });
  if (capabilities) out.capabilities = capabilities;
  // access.requiresApiKey is intentionally omitted: its field name is
  // secret-shaped, and it carries no value worth exporting.
  const access = pickNested(raw.access, {
    type: (o) => safeText(o.type, { max: 60 }),
    pricingStatus: (o) => safeText(o.pricingStatus, { max: 60 }),
  });
  if (access) out.access = access;
  const integration = pickNested(raw.integration, {
    level: (o) => safeText(o.level, { max: 60 }),
    adapterType: (o) => safeText(o.adapterType, { max: 60 }),
    status: (o) => safeText(o.status, { max: 60 }),
    baseUrl: (o) => safeUrl(o.baseUrl),
    format: (o) => safeText(o.format, { max: 60 }),
  });
  if (integration) out.integration = integration;
  const compatibilityNote = safeText(raw.compatibilityNote, { max: MAX_DESCRIPTION });
  if (compatibilityNote) out.compatibilityNote = compatibilityNote;
  const provenance = pickNested(raw.provenance, {
    ecosystemRecordId: (o) => safeText(o.ecosystemRecordId, { max: 160 }),
    discoveredAt: (o) => safeTimestamp(o.discoveredAt),
    adoptedVia: (o) => safeText(o.adoptedVia, { max: 80 }),
  });
  if (provenance) out.provenance = provenance;

  let rawModels;
  if (Object.prototype.hasOwnProperty.call(modelsById, id)) rawModels = modelsById[id];
  else if (isPlainObject(raw.modelSupport)) rawModels = raw.modelSupport.models;
  if (rawModels !== undefined) {
    out.models = sanitizeModels(rawModels, id, issues);
    out.modelCount = out.models.length;
  } else if (isPlainObject(raw.modelSupport)) {
    const count = safeCount(raw.modelSupport.count);
    if (count !== undefined) out.modelCount = count;
  }
  return out;
}

const GATEWAY_RULES = [
  { prefix: 'gw_baseurl_', field: 'baseUrl', kind: 'url' },
  { prefix: 'gw_model_', field: 'model', kind: 'model' },
  { prefix: 'gw_paid_', field: 'paid', kind: 'bool' },
];

function normalizeFormat(value) {
  const text = safeText(value, { max: 40 });
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'openai' || lower === 'openai-compatible') return 'openai';
  if (lower === 'anthropic') return 'anthropic';
  return undefined;
}

// Only explicit gateway keys are ever passed to `read`. gw_key_<id> (API keys),
// fallback plans, recent models, environment variables and all other
// localStorage entries are never even read, let alone exported.
export function collectGatewaySettings({ keys = [], read = () => null } = {}) {
  const issues = [];
  const providers = new Map();
  let customFormat = null;
  let settingsCount = 0;
  const keyList = Array.isArray(keys) ? keys : [];

  for (const key of keyList) {
    if (typeof key !== 'string') continue;
    if (key === 'gw_custom_format') {
      const rawFormat = read(key);
      const format = normalizeFormat(rawFormat);
      if (format) { customFormat = format; settingsCount++; }
      else if (rawFormat !== null && rawFormat !== undefined && rawFormat !== '') {
        issues.push('gw_custom_format: unsupported value omitted');
      }
      continue;
    }
    const rule = GATEWAY_RULES.find((r) => key.startsWith(r.prefix));
    if (!rule) continue;
    const provider = safeRef(key.slice(rule.prefix.length));
    if (!provider) {
      issues.push(`Gateway setting omitted: invalid provider reference in ${key}`);
      continue;
    }
    const raw = read(key);
    let value;
    if (rule.kind === 'url') value = safeUrl(raw);
    else if (rule.kind === 'model') value = safeRef(raw, { model: true });
    else value = raw === '1' ? true : raw === '0' ? false : undefined;
    if (value === undefined) {
      if (raw !== null && raw !== undefined && raw !== '') issues.push(`Gateway setting omitted: invalid value for ${key}`);
      continue;
    }
    if (value === null) continue;
    const entry = providers.get(provider) || { provider };
    entry[rule.field] = value;
    providers.set(provider, entry);
    settingsCount++;
  }

  return { customFormat, providers: [...providers.values()], settingsCount, issues };
}

function normalizeGateway(gateway, issues) {
  if (gateway === null || gateway === undefined) {
    return { customFormat: null, providers: [], settingsCount: 0 };
  }
  if (!isPlainObject(gateway)) {
    issues.push('gateway settings omitted (unexpected shape)');
    return { customFormat: null, providers: [], settingsCount: 0 };
  }
  const customFormat = normalizeFormat(gateway.customFormat) || null;
  const providers = [];
  for (const raw of Array.isArray(gateway.providers) ? gateway.providers : []) {
    if (!isPlainObject(raw)) {
      issues.push('gateway setting: malformed record omitted');
      continue;
    }
    collectUnsafe(raw, 'gateway setting', issues);
    if (hasDangerousKey(raw)) {
      issues.push('gateway setting: dangerous key rejected, record omitted');
      continue;
    }
    const provider = safeRef(raw.provider);
    if (!provider) {
      issues.push('gateway setting: missing or invalid provider omitted');
      continue;
    }
    const entry = { provider };
    const baseUrl = safeUrl(raw.baseUrl);
    if (baseUrl) entry.baseUrl = baseUrl;
    const model = safeRef(raw.model, { model: true });
    if (model) entry.model = model;
    const paid = safeBool(raw.paid);
    if (paid !== undefined) entry.paid = paid;
    providers.push(entry);
  }
  return {
    customFormat,
    providers,
    settingsCount: safeCount(gateway.settingsCount) ?? providers.length + (customFormat ? 1 : 0),
  };
}

// Final defence in depth: remove any unsafe key from the built document even
// if a future allowlist change accidentally adds one.
function stripUnsafe(value, issues) {
  if (Array.isArray(value)) return value.map((item) => stripUnsafe(item, issues));
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value)) {
      if (DANGEROUS_KEYS.has(key) || SECRET_FIELD_RE.test(key)) {
        issues.push(`Output sanitizer removed unsafe field: ${key}`);
        continue;
      }
      out[key] = stripUnsafe(value[key], issues);
    }
    return out;
  }
  return value;
}

export function buildWorkspaceExport({
  customProviders = [],
  adoptedProviders = [],
  customModels = {},
  adoptedModels = {},
  gateway = null,
  profiles = [],
  exclusions = [],
  exportedAt = new Date().toISOString(),
  appVersion = APP_VERSION,
} = {}) {
  // Caller-supplied reasons are rendered in the preview and saved in the file,
  // so they are treated as untrusted text just like every other field.
  const issues = (Array.isArray(exclusions) ? exclusions : [])
    .map((item) => safeText(item, { max: 500 }))
    .filter(Boolean);
  const stamp = safeTimestamp(exportedAt) || new Date().toISOString();
  const version = safeText(appVersion, { max: 60 }) || APP_VERSION;
  const customById = isPlainObject(customModels) ? customModels : {};
  const adoptedById = isPlainObject(adoptedModels) ? adoptedModels : {};

  const safeCustom = (Array.isArray(customProviders) ? customProviders : [])
    .slice(0, MAX_CUSTOM_PROVIDERS)
    .map((raw) => sanitizeCustomProvider(raw, customById, issues))
    .filter(Boolean);
  const safeAdopted = (Array.isArray(adoptedProviders) ? adoptedProviders : [])
    .slice(0, MAX_ADOPTED_PROVIDERS)
    .map((raw) => sanitizeAdoptedProvider(raw, adoptedById, issues))
    .filter(Boolean);
  const safeGateway = normalizeGateway(gateway, issues);

  const safeProfiles = (Array.isArray(profiles) ? profiles : [])
    .slice(0, MAX_PROFILES)
    .map((raw, index) => {
      const result = validateProfile(raw, `profiles[${index}]`);
      if (!result.ok) {
        issues.push(...result.errors.map((error) => `configuration profile: ${error}`));
        return null;
      }
      return result.profile;
    })
    .filter(Boolean);

  if (Array.isArray(customProviders) && customProviders.length > MAX_CUSTOM_PROVIDERS) {
    issues.push(`custom providers truncated to ${MAX_CUSTOM_PROVIDERS}`);
  }
  if (Array.isArray(adoptedProviders) && adoptedProviders.length > MAX_ADOPTED_PROVIDERS) {
    issues.push(`adopted providers truncated to ${MAX_ADOPTED_PROVIDERS}`);
  }
  if (Array.isArray(profiles) && profiles.length > MAX_PROFILES) {
    issues.push(`configuration profiles truncated to ${MAX_PROFILES}`);
  }

  const document = stripUnsafe({
    format: WORKSPACE_BACKUP_KIND,
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    exportedAt: stamp,
    appVersion: version,
    workspace: {
      customProviders: safeCustom,
      adoptedProviders: safeAdopted,
      gateway: safeGateway,
      profiles: safeProfiles,
    },
    security: {
      // The field name itself must not match the secret-shaped field rules.
      sensitiveDataIncluded: false,
      note: 'API keys, proxy tokens, environment credentials, raw Claude settings, Claude backups, cookies, absolute paths, runtime state and execution history are never included. Reconfigure credentials on the destination machine.',
    },
  }, issues);

  const customModelCount = document.workspace.customProviders.reduce((n, p) => n + (p.models?.length || 0), 0);
  const adoptedModelCount = document.workspace.adoptedProviders.reduce((n, p) => n + (p.models?.length || 0), 0);
  document.summary = {
    customProviders: document.workspace.customProviders.length,
    adoptedProviders: document.workspace.adoptedProviders.length,
    customModels: customModelCount,
    adoptedModels: adoptedModelCount,
    gatewaySettings: document.workspace.gateway.settingsCount,
    profiles: document.workspace.profiles.length,
    excludedRecords: issues.length,
    exclusions: issues.slice(0, MAX_EXCLUSIONS_IN_FILE),
  };
  if (issues.length > MAX_EXCLUSIONS_IN_FILE) {
    document.summary.exclusions.push(`… ${issues.length - MAX_EXCLUSIONS_IN_FILE} more excluded/unsupported records`);
  }
  return document;
}

export function workspaceBackupFilename(exportedAt) {
  const stamp = safeTimestamp(exportedAt);
  const day = stamp ? stamp.slice(0, 10) : new Date().toISOString().slice(0, 10);
  return `nexference-workspace-backup-${day}.json`;
}
