// ═══════════════════════════════════════════════════════════════
//  Execution Registry (v0.9.0)
//
//  Single source of truth for *which* sources can actually execute and
//  *how*. Cloud execution is driven by provider API dialect; local
//  execution is driven by a runtime's real HTTP contract. Anything we
//  have not honestly implemented is reported as unsupported rather than
//  faked.
// ═══════════════════════════════════════════════════════════════

import { RUNTIMES } from '../local/runtimes.js';
import { PROVIDERS, getProvider } from '../providers/registry.js';
import { loadDynamicProviders } from '../providers/dynamic/dynamicProviderStore.js';
import { listCustomProviders } from '../providers/custom/customProviderStore.js';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

// API dialects we can genuinely execute against today.
export const EXEC_FORMATS = ['openai', 'anthropic', 'gemini'];

// Local runtimes with a real, implemented execution contract.
// `kind: 'ollama'`  -> native /api/chat (newline-JSON streaming)
// `kind: 'openai'`  -> OpenAI-compatible /v1/chat/completions (SSE)
// Ports are the tools' well-known defaults; reachability is verified at
// request time, so an unstarted runtime is reported honestly as offline.
export const RUNTIME_EXEC = {
  ollama: { kind: 'ollama', baseUrl: 'http://localhost:11434/api/', label: 'Ollama', streaming: true },
  lmstudio: { kind: 'openai', baseUrl: 'http://localhost:1234/v1/', label: 'LM Studio', streaming: true },
  vllm: { kind: 'openai', baseUrl: 'http://localhost:8000/v1/', label: 'vLLM', streaming: true },
  sglang: { kind: 'openai', baseUrl: 'http://localhost:30000/v1/', label: 'SGLang', streaming: true },
  llamacpp: { kind: 'openai', baseUrl: 'http://localhost:8080/v1/', label: 'llama.cpp', streaming: true },
};

export function getRuntimeExec(id) {
  return RUNTIME_EXEC[id] || null;
}

// LM Studio's Local Server port is not fixed: it honours a configured port when
// free, otherwise binds the next free one, and `lms server start` reuses the
// "last used" port, which can drift from the value in http-server-config.json.
// Probing only 1234 leaves a healthy server looking offline — which is exactly
// why clicking Start appeared to do nothing. Discover it instead: try the
// configured port, the last known-good URL, and the usual Port range.
const lastGoodBase = new Map();

function lmStudioCandidates(defaultBase) {
  const bases = [];
  let host = '127.0.0.1';
  let configuredPort = null;
  const root = join(homedir(), '.lmstudio');
  // Not an LM Studio machine: don't pay for a port sweep on every poll.
  if (!existsSync(root)) return defaultBase ? [defaultBase] : [];
  try {
    const cfgPath = join(root, '.internal', 'http-server-config.json');
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      configuredPort = Number(cfg.port) || null;
      const iface = typeof cfg.networkInterface === 'string' ? cfg.networkInterface : '';
      if (iface && iface !== '0.0.0.0' && iface !== '::') host = iface;
    }
  } catch { /* fall back to defaults */ }

  const push = (url) => { if (url && !bases.includes(url)) bases.push(url); };
  // A URL that answered recently is the strongest hint, but it is only a
  // preference: the probe still verifies it on every call.
  push(lastGoodBase.get('lmstudio'));
  if (configuredPort) push(`http://${host}:${configuredPort}/v1/`);
  for (let port = 1234; port <= 1244; port++) push(`http://${host}:${port}/v1/`);
  push(defaultBase);
  return bases;
}

function baseUrlsFor(id, defaultBase) {
  return id === 'lmstudio' ? lmStudioCandidates(defaultBase) : defaultBase ? [defaultBase] : [];
}

// Probe every candidate in parallel: closed loopback ports fail instantly, so a
// wider list does not slow detection down.
async function probeOpenAICompat(id, defaultBase) {
  const candidates = baseUrlsFor(id, defaultBase);
  const attempts = await Promise.allSettled(candidates.map(async (base) => {
    const r = await fetch(base + 'models', { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return { base, ok: false };
    const j = await r.json().catch(() => ({}));
    return {
      base,
      ok: true,
      models: Array.isArray(j.data) ? j.data.map((m) => m.id).filter(Boolean) : [],
    };
  }));
  let answered = false;
  for (const attempt of attempts) {
    if (attempt.status !== 'fulfilled') continue;
    if (attempt.value.ok) {
      lastGoodBase.set(id, attempt.value.base);
      return { reachable: true, running: true, models: attempt.value.models, baseUrl: attempt.value.base };
    }
    answered = true;
  }
  return { reachable: answered, running: false, models: [], baseUrl: defaultBase };
}

// Probe a local runtime for reachability + installed models (honest check).
export async function probeRuntime(id) {
  const cfg = RUNTIME_EXEC[id];
  if (!cfg) return { reachable: false, running: false, models: [] };
  try {
    if (cfg.kind === 'ollama') {
      const r = await fetch('http://localhost:11434/api/tags', { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return { reachable: true, running: false, models: [] };
      const j = await r.json();
      return { reachable: true, running: true, models: (j.models || []).map((m) => m.name) };
    }
    return await probeOpenAICompat(id, cfg.baseUrl);
  } catch {
    return { reachable: false, running: false, models: [] };
  }
}

// Honest support matrix consumed by the UI and the capabilities endpoint.
export function getExecutionCapabilities() {
  const cloud = PROVIDERS.map((p) => {
    const executable = EXEC_FORMATS.includes(p.format);
    return {
      id: p.id,
      name: p.name || p.id,
      format: p.format,
      supportsExecution: executable,
      streaming: executable,
      requiresKey: true,
      note: executable
        ? null
        : 'Model discovery supported; execution not yet implemented for this API format.',
    };
  });

  // Adopted ecosystem providers (dyn:*) with a declared, executable dialect.
  for (const d of loadDynamicProviders().providers) {
    if (d.status !== 'active') continue;
    const fmt = d.integration && d.integration.adapterType;
    if (!fmt || !EXEC_FORMATS.includes(fmt)) continue;
    cloud.push({
      id: d.id,
      name: d.name || d.id,
      format: fmt,
      supportsExecution: true,
      streaming: true,
      requiresKey: d.requiresKey !== false,
      note: 'Adopted provider.',
    });
  }

  // User-created custom providers (cst:*) — user-declared format.
  for (const c of listCustomProviders()) {
    if (c.lifecycle !== 'active') continue;
    const fmt = c.api && c.api.format;
    if (!fmt || fmt === 'unknown' || !EXEC_FORMATS.includes(fmt)) continue;
    cloud.push({
      id: c.id,
      name: (c.identity && c.identity.name) || c.id,
      format: fmt,
      supportsExecution: true,
      streaming: true,
      requiresKey: c.requiresKey !== false,
      note: 'Custom provider.',
    });
  }

  const local = RUNTIMES.map((rt) => {
    const cfg = RUNTIME_EXEC[rt.id];
    if (!cfg) {
      return {
        id: rt.id,
        name: rt.name,
        supportsExecution: false,
        streaming: false,
        note: 'Detection supported; execution adapter not implemented yet.',
      };
    }
    return {
      id: rt.id,
      name: cfg.label || rt.name,
      supportsExecution: true,
      streaming: cfg.streaming,
      baseUrl: cfg.baseUrl,
      note: cfg.kind === 'ollama'
        ? 'Full local execution (chat + streaming) via native API.'
        : 'OpenAI-compatible local server (chat + streaming) when running.',
    };
  });
  return { cloud, local };
}
