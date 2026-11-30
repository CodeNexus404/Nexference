// ═══════════════════════════════════════════════════════════════
//  Custom Provider Model Fetch (v2.1.0)
//
//  Shared model-list resolution for user-created custom
//  providers, used by BOTH the /fetch-models route and the startup
//  background fetch:
//
//    1. Official /v1/models endpoint — with the user's transient
//       key when supplied (never persisted).
//    2. Keyless /api/pricing — new-one-api gateway convention
//       (NARA, Agent Router, Orca Router…) exposing every SERVED
//       model with real quota/pricing ratios (live truth — matches
//       the storefront's own live free count).
//    2.5. Storefront sitemap enumeration — a last-resort signal ONLY:
//       storefronts keep offline/deprecated model pages published,
//       so it over-counts live models. When a live catalogue exists
//       (tiers 1-2) it wins; the sitemap fills in when nothing else
//       does (bot-challenged storefronts with no pricing endpoint).
//    2.6. Storefront embedded pricing overlay — when only the sitemap
//       is available, many storefronts still embed the REAL per-model
//       prices/free flags in their Next.js RSC payload ("surface"/
//       "priceIn"/"priceOut"/"isFree"). Overlay that onto the sitemap
//       ids so free/paid is gateway truth, not a paid-by-default guess
//       (Token Harbour lists ~3 free ·:free· surfaces this way).
//    3. Strict website scraping — only tokens that start with a
//       known model-family prefix; never asset hashes or version
//       fragments.
//
//  No secrets are persisted anywhere — keys are request-scoped.
// ═══════════════════════════════════════════════════════════════

import { FREE_NAME_RE, normalizePricing } from '../modelClassifier.js';
import { safeFetch } from '../../utils/urlPolicy.js';

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// Free-tier id/name marker (shared with the Model Classifier): matches "free" as
// a whole token at a delimiter — free/claude-opus-4.6, free:gpt-4o, free-gpt4,
// gpt-4o:free, "Free GPT-4". Gateways like APInex / Inference Dahl flag free
// models purely by this convention with no pricing to classify from.
const FREE_ID = FREE_NAME_RE;

function timeoutFetch(url, { headers = {}, ms = 10000, allowPrivate = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return safeFetch(url, { headers, signal: controller.signal }, { allowPrivate })
    .finally(() => clearTimeout(timer));
}

// ── 1. Official /models endpoint (OpenAI / Anthropic / Gemini shapes) ──
async function tryOfficialApi(rec, key) {
  if (!rec.api?.baseUrl || !rec.api?.format || rec.api.format === 'unknown') return null;
  try {
    const base = rec.api.baseUrl.endsWith('/') ? rec.api.baseUrl : rec.api.baseUrl + '/';
    let endpoint;
    const headers = { 'user-agent': UA };
    if (rec.api.format === 'gemini') {
      endpoint = `${base}models?key=${encodeURIComponent(key || '')}&pageSize=1000`;
    } else if (rec.api.format === 'anthropic') {
      const modelsPath = base.endsWith('/v1/') ? 'models' : 'v1/models';
      endpoint = `${base}${modelsPath}`;
      if (key) {
        headers['x-api-key'] = key;
        headers['Authorization'] = `Bearer ${key}`;
      }
      headers['anthropic-version'] = '2023-06-01';
    } else {
      endpoint = `${base}models`;
      if (key) headers['Authorization'] = `Bearer ${key}`;
    }
    // A stored provider base URL may be an intentionally local runtime. Website
    // scrape tiers below remain public-only.
    const resp = await timeoutFetch(endpoint, { headers, allowPrivate: true });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    const list = data?.data || data?.models || data?.results || data?.model_list || (Array.isArray(data) ? data : []);
    // Some gateways (Kira AI…) mark free models with an explicit is_free/free
    // flag and return no pricing object — synthesize a zero pricing from it so
    // free models aren't misclassified as paid by the no-signal default. Pricing
    // also arrives as an array of volume tiers on some gateways (Requesty) —
    // normalizePricing flattens it to { input, output } so the client badge and
    // the server classifier see the same free/paid truth.
    const flagFree = (m) => m.is_free === true || m.is_free === 1 || m.free === true || m.free === 1 || m.isFree === true;
    const models = list
      .filter((m) => m && (m.id || m.model_name || m.name))
        .map((m) => ({
          id: m.id || m.model_name || m.name,
          name: m.display_name || m.displayName || m.name || m.id,
          pricing: normalizePricing(m.pricing) || (flagFree(m) ? { input: 0, output: 0 } : null),
          context_length: m.context_length || m.contextLength || m.max_context_tokens || null,
          capabilities: m.capabilities || null,
          // Some gateways publish per-model capability flags that decide whether
          // the model can work AT ALL for a given client. Requesty, for example,
          // serves 719 models but flags 32 as supports_tool_calling=false and 22
          // as image-generation only — Claude Code needs tool calling, so those
          // entries can only ever fail. Dropping the flags here meant the picker
          // offered models that could not possibly run, and the user got a bare
          // 404 "please check the model you provided" with nothing to act on.
          // Preserve them so the Claude Code surface can filter and explain.
          api: m.api || m.api_type || m.apiType || null,
          supports_tool_calling: m.supports_tool_calling ?? m.supportsToolCalling ?? null,
          supports_image_generation: m.supports_image_generation ?? m.supportsImageGeneration ?? null,
        }));
    return models.length ? { models, source: 'official-api' } : null;
  } catch { return null; }
}

// ── 2. Keyless /api/pricing (new-one-api gateways) ──
async function tryPricingApi(rec) {
  try {
    const origin = rec.api?.baseUrl
      ? new URL(rec.api.baseUrl).origin
      : (rec.identity?.website ? new URL(rec.identity.website).origin : null);
    if (!origin) return null;
    const resp = await timeoutFetch(`${origin}/api/pricing`, { headers: { 'user-agent': UA } });
    if (!resp.ok) return null;
    const data = await resp.json().catch(() => null);
    const list = Array.isArray(data?.data) ? data.data : (Array.isArray(data) ? data : []);
    const models = list
      .filter((m) => m && (m.alias || m.model_name || m.id))
      .map((m) => {
        const id = m.alias || m.model_name || m.id;
        const inputRatio = Number(m.input_credit_per_1k ?? m.model_ratio ?? NaN);
        const outputRatio = Number(m.output_credit_per_1k ?? m.completion_ratio ?? NaN);
        // model_money (per-1k money price) is the charge for quota_type-1
        // "credit by money" models, which carry no meaningful quota ratio;
        // some gateways report that rate under model_price instead.
        const money = Number(m.model_money ?? m.model_price ?? NaN);
        // The gateway's explicit free flag is authoritative (some gateways
        // mark is_free on free-tier models that still carry a non-zero quota
        // weight and no `:free`/`-free` suffix — e.g. UNO Router's free
        // reps). Honor it exactly like tryOfficialApi does.
        const flaggedFree = m.is_free === true || m.is_free === 1 || m.free === true || m.free === 1 || m.isFree === true;
        // Ratios here are token-quota weights, not money. A model is free when
        // it costs zero credits, OR the gateway marks it explicitly free via
        // the `-free`/`:free` id convention (free-tier models that carry a
        // non-zero quota weight but consume no balance on the free plan).
        // A zero ratio only means free when the model is quota-priced — a
        // money-priced model (model_money > 0, quota_type 1) is paid regardless
        // of its quota ratio (e.g. UNO Router's image models: ratio 0, $0.02).
        const zeroCredit = flaggedFree ||
          (Number.isFinite(inputRatio) && inputRatio === 0 && money === 0) ||
          FREE_ID.test(id);
        const paidSignal =
          (Number.isFinite(inputRatio) && inputRatio !== 0) ||
          (Number.isFinite(outputRatio) && outputRatio !== 0) ||
          (Number.isFinite(money) && money > 0) ||
          Number(m.model_price) > 0;
        const isPaid = !zeroCredit && paidSignal;
        // Money-priced models report their money rate when they carry no quota
        // weight — keeps them visibly paid instead of a confusing zero.
        const inP = isPaid && Number.isFinite(inputRatio) && inputRatio > 0 ? inputRatio
          : (isPaid && Number.isFinite(money) && money > 0 ? money : 0);
        const outP = isPaid && Number.isFinite(outputRatio) && outputRatio > 0 ? outputRatio : inP;
        return {
          id,
          name: m.display_name || id,
          pricing: isPaid ? { input: inP, output: outP } : { input: 0, output: 0 },
          context_length: m.max_context_tokens || null,
          capabilities: {
            streaming: m.supports_streaming ?? null,
            vision: m.supports_vision ?? null,
            image: m.supports_image_generation ?? null,
            video: m.supports_video_generation ?? null,
            reasoning: m.reasoning ?? null,
          },
        };
      });
    return models.length ? { models, source: 'pricing-api' } : null;
  } catch { return null; }
}

// ── 2.5 Sitemap catalog enumeration (Cloudflare / JS storefronts) ──
// Some gateways wrap their model catalog in a marketing storefront whose
// models page is locked behind auth or a bot challenge, while the SEO sitemap
// stays fully public and enumerates every model as /models/<vendor>/<id>.
// UNO Router lists 480+ ids there, but most are offline/deprecated pages the
// storefront keeps published — its LIVE catalogue is the ~240 /api/pricing
// rows (137 free). So the sitemap is only a LAST-RESORT source used when no
// live catalogue (official /models or /api/pricing) is available. Free/paid
// is decided by the `:free` convention, since sitemaps carry no pricing.
async function trySitemapCatalog(rec) {
  // The sitemap is a storefront artifact — prefer the WEBSITE origin (the API
  // origin often 404s it, e.g. unorouter.com vs api.unorouter.com), and fall
  // back to the API origin for gateways that host their own storefront there.
  const websiteOrigin = rec.identity?.website ? new URL(rec.identity.website).origin : null;
  const apiOrigin = rec.api?.baseUrl ? new URL(rec.api.baseUrl).origin : null;
  const origins = [...new Set([websiteOrigin, apiOrigin].filter(Boolean))];
  if (!origins.length) return null;
  for (const origin of origins) {
    try {
      const resp = await timeoutFetch(`${origin}/sitemap.xml`, { headers: { 'user-agent': UA }, ms: 12000 });
      if (!resp.ok) continue;
      const xml = await resp.text();
      if (!xml || xml.length > 12_000_000) continue;

      const locs = new Set([...xml.matchAll(/<url>\s*<loc>([^<]+)<\/loc>/g)].map((m) => m[1]));
      // Sitemap indexes: follow the sub-sitemaps one level deep.
      const subsitemaps = [...xml.matchAll(/<sitemap>\s*<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
      if (subsitemaps.length) {
        for (const sub of subsitemaps.slice(0, 25)) {
          try {
            const res = await timeoutFetch(sub, { headers: { 'user-agent': UA }, ms: 10000 });
            if (!res.ok) continue;
            const subXml = await res.text();
            if (subXml && subXml.length <= 12_000_000) {
              [...subXml.matchAll(/<url>\s*<loc>([^<]+)<\/loc>/g)].forEach((m) => locs.add(m[1]));
            }
          } catch { /* skip a broken sub-sitemap */ }
        }
      }
      if (!locs.size) continue;

      // Model ids hang off /models/<vendor>/<id> routes. Anchor on the URL shape
      // itself (never trust a free-text token here): the segment right after
      // /models/<vendor>/ is a model id; a lone /models/<id> segment must at
      // least carry a version digit or a free marker so vendor/category pages
      // (single bare words) are never mistaken for models.
      const JUNK = /(^|[-_.])(css|js|mjs|png|svg|ico|woff2?|ttf|eot|map|chunk|\d{6,}|[0-9a-f]{8,})/i;
      const FILE_EXT = /\.(png|jpg|jpeg|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|map|json|xml|txt|pdf|zip|html?)$/i;
      const MODELISH = /^[A-Za-z0-9][A-Za-z0-9._:/'-]{2,72}$/;
      const ids = new Map();
      for (const url of locs) {
        const segs = url.replace(/\/+$/, '').split('?')[0].split('/').filter(Boolean);
        const mIdx = segs.findIndex((s) => s.toLowerCase() === 'models');
        if (mIdx === -1) continue;
        const after = segs.slice(mIdx + 1);
        if (!after.length || after.length > 2) continue;
        let id;
        if (after.length === 2) {
          id = after[1]; // /models/<vendor>/<id>
        } else {
          id = after[0]; // /models/<id> — needs a digit or free marker to qualify
          if (!/(\d|free)/i.test(id)) continue;
        }
        try { id = decodeURIComponent(id); } catch { continue; }
        if (!id || id.length < 3 || !/[a-zA-Z]/.test(id) || !MODELISH.test(id) || JUNK.test(id) || FILE_EXT.test(id)) continue;
        if (!ids.has(id)) {
          ids.set(id, {
            id,
            name: id,
            // Honest default (same rule as the website scrape below): a free-marked
            // id is free; anything else is paid — never claim free without a signal.
            pricing: FREE_ID.test(id) ? { input: 0, output: 0 } : { input: 1, output: 1 },
            context_length: null,
          });
        }
      }
      const models = [...ids.values()].slice(0, 2000);
      return models.length ? { models, source: 'sitemap' } : null;
    } catch { /* try the next origin / bail silently */ }
  }
}

// ── 2.6 Storefront embedded pricing overlay ──
// Modern storefronts (Next.js / RSC) embed the live model catalogue — surface
// id, priceIn, priceOut, and an explicit isFree flag — directly in the page's
// serialized payload as `\"surface\":\"…\",…,\"priceIn\":4,…,\"isFree\":false`
// (backslash-escaped quotes). A sitemap gives us the broad id list but no
// pricing; this overlay restores the REAL free/paid truth when the site embeds
// it, so sitemap-only providers are never guessed as all-paid.
function parseStorefrontRows(html) {
  const rows = [];
  // Normalize the RSC/JS-string quoting so both `{\"surface\"…}` (escaped) and
  // plain `{"surface"…}` payloads parse the same way.
  const src = html.replace(/\\(["\\/bfnrtu])/g, '$1');
  const st = /\{\s*"surface"\s*:\s*"([^"]+)"/g;
  let m;
  while ((m = st.exec(src)) !== null) {
    const open = src.lastIndexOf('{', m.index);
    if (open === -1) continue;
    let depth = 0;
    let end = -1;
    for (let j = open; j < src.length; j++) {
      const c = src[j];
      if (c === '{') depth += 1;
      else if (c === '}') { depth -= 1; if (depth === 0) { end = j; break; } }
    }
    if (end === -1) continue;
    let obj;
    try { obj = JSON.parse(src.slice(open, end + 1)); } catch { continue; }
    const surf = obj?.surface;
    if (typeof surf !== 'string' || !surf || !('isFree' in obj)) continue;
    rows.push({
      surface: surf,
      priceIn: obj.priceIn,
      priceOut: obj.priceOut,
      isFree: obj.isFree === true || obj.isFree === 1,
    });
  }
  return rows;
}

async function tryStorefrontPricing(rec) {
  const website = rec.identity?.website;
  if (!website) return null;
  try {
    const origin = new URL(website).origin;
    const candidates = [`${origin}/models`, `${origin}/`, `${origin}/models?free=true`];
    for (const url of candidates) {
      try {
        const resp = await timeoutFetch(url, { headers: { 'user-agent': UA }, ms: 10000 });
        if (!resp.ok) continue;
        const html = await resp.text();
        if (!html || html.length > 15_000_000) continue;
        const rows = parseStorefrontRows(html);
        // One row is never a catalogue signal (could be a hero/product snippet) —
        // require real breadth or an explicit free row so we act on actual data.
        if (rows.length >= 2) {
          const priced = rows.filter((r) => r.priceIn != null || r.priceOut != null);
          if (priced.length >= 2 || rows.some((r) => r.isFree)) return rows;
        }
      } catch { /* try next candidate */ }
    }
  } catch { /* no usable storefront */ }
  return null;
}

// ── 3. Strict website scraping (never produce junk tokens) ──
async function tryWebsiteScrape(rec) {
  if (!rec.identity?.website) return null;
  try {
    const resp = await timeoutFetch(rec.identity.website, { headers: { 'user-agent': UA }, ms: 8000 });
    const html = await resp.text();
    const models = new Set();

    // Known vendor prefixes — only tokens that start with a real model family.
    const VENDOR_PREFIX = /^(gpt|chatgpt|o[134](-|$)|claude|gemini|deepseek|qwen|mistral|mixtral|llama|codellama|kimi|grok|glm|zai|minimax|muse|agnes|laguna|mimo|stepfun|nano|phi|yi|falcon|command|dbrx|embed|whisper|dall|flux|stable|sonnet|opus|haiku|auto)/;
    // Junk patterns — asset hashes, version fragments, css classes, file names.
    const JUNK = /(^|[-_.])(css|js|mjs|png|svg|ico|woff2?|ttf|eot|map|chunk|v\d+(\.|$)|\d{6,}|[0-9a-f]{8,})/i;
    const FILE_EXT = /\.(png|jpg|jpeg|gif|webp|svg|ico|css|js|mjs|woff2?|ttf|eot|map|json|xml|txt|pdf|zip|html?)$/i;

    // Pattern A: quoted strings in JSON/JS contexts ("model":"x" / "id":"x" / alias)
    const jsonModelPattern = /["'](?:model|id|name|model_id|model-name|alias)["']\s*:\s*["']([a-zA-Z][\w./-]{3,60})["']/g;
    let match;
    while ((match = jsonModelPattern.exec(html)) !== null) {
      const m = match[1].toLowerCase();
      if (VENDOR_PREFIX.test(m) && !JUNK.test(m) && !FILE_EXT.test(m)) models.add(m);
    }

      // Pattern B: plain-text vendor model names (rendered HTML text only).
      //
      // A candidate is kept only if it contains a DIGIT somewhere. A marketing
      // page that merely says "Qwen" or "Llama" is naming a model FAMILY, not a
      // model, and the resulting bare id ("qwen") 404s on a real /chat/completions
      // endpoint. This bit Cavoti: its homepage just mentions Qwen, so the card
      // shipped with exactly one fake model and nothing usable. Genuine ids always
      // carry a version or a parameter count (Qwen2.5, llama-3.3-70b, o3-mini),
      // so a digit anywhere in the token is the reliable test — requiring the digit
      // *after* the dash would wrongly drop o1/o3/o4-mini, where it comes first.
      const textContent = html
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ');
      const textModelPattern = /\b(gpt-[\w.-]+|claude-[\w.-]+|gemini-[\w.-]+|deepseek-[\w.-]+|qwen[\w.-]*|mistral-[\w.-]+|kimi-[\w.-]+|grok-[\w.-]+|glm-[\w.-]+|minimax-[\w.-]+|agnes-[\w.-]+|muse-[\w.-]+|llama[\w.-]*|o[134]-[\w.-]+)\b/gi;
      while ((match = textModelPattern.exec(textContent)) !== null) {
        const m = match[1].toLowerCase();
        if (!/\d/.test(m)) continue;                 // bare family label — not a model
        if (!JUNK.test(m) && !FILE_EXT.test(m) && m.length < 60) models.add(m);
      }

    // Pattern C: <option value="…"> lists
    const optionPattern = /<option[^>]*value="([a-zA-Z][\w./-]{3,60})"[^>]*>/gi;
    while ((match = optionPattern.exec(html)) !== null) {
      const m = match[1].toLowerCase();
      if (VENDOR_PREFIX.test(m) && !JUNK.test(m) && !FILE_EXT.test(m)) models.add(m);
    }

    const list = [...models].slice(0, 500).map(id => ({
      id,
      name: id.split(/[-._]/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' '),
      // Honest default: scraped catalogues carry no pricing signal, so a
      // free-marked id is treated as free; anything else is paid (never claim
      // free without a signal).
      pricing: FREE_ID.test(id) ? { input: 0, output: 0 } : { input: 1, output: 1 },
      context_length: null,
    }));
    return list.length ? { models: list, source: 'website' } : null;
  } catch { return null; }
}

// ─── Public: resolve a custom provider's model list ───
// Returns { ok, models, source, reason } — models carry `source:'fetched'`.
// Strategy: the official /models endpoint is the source of truth for WHICH
// models exist, but it rarely carries pricing — so when tier 1 succeeds we
// ALSO pull the keyless /api/pricing catalogue and merge its real free/paid
// data in. That keeps the Include-paid toggle meaningful in every case:
//   - pricing present & zero  → free
//   - pricing present & >0    → paid (with ratios)
//   - no pricing signal       → `-free`/`:free` id convention decides,
//                               otherwise honestly unknown → treated paid.
// The key is used transiently for tier 1 only and never persisted.
export async function fetchCustomProviderModelsList(rec, key = '') {
  if (!rec) return { ok: false, models: [], reason: 'No provider record.' };
  if (!rec.api?.baseUrl && !rec.identity?.website) return { ok: false, models: [], reason: 'No base URL or website configured.' };
  if (rec.api?.format === 'unknown' && !rec.identity?.website) return { ok: false, models: [], reason: 'Cannot fetch models for unknown format with no website.' };

  const pricing = await tryPricingApi(rec); // may be null — that's fine
  const pricingById = new Map((pricing?.models || []).map(m => [m.id, m]));
  const freeConvention = (id) => FREE_ID.test(id);
  // Storefront sitemap enumeration is a LAST-RESORT signal only: it includes
  // offline/deprecated model pages the storefront keeps published (UNO Router
  // lists 480+ ids, but only its live catalogue — the ~240 /api/pricing rows —
  // is actually servable right now). When a live catalog (pricing or /models)
  // exists it is the source of truth; the sitemap only fills in when there is
  // nothing else.
  const sitemap = await trySitemapCatalog(rec);

  // Tier 1 — official /models with the user's transient key. UNION with the
  // pricing catalogue: some gateways return only the user's plan-allotted
  // subset from /models, while /api/pricing lists the FULL catalogue. Tier-1
  // entries win on name/context; catalogue-only entries are appended so the
  // card badge never shrinks from "57 total" to "10 total" after a keyed
  // refresh. Pricing always comes from the catalogue when available.
  const tier1 = await tryOfficialApi(rec, key);
  if (tier1) {
    const merged = [];
    const seen = new Set();
    for (const m of tier1.models) {
      const pm = pricingById.get(m.id);
      seen.add(m.id);
      if (pm) {
        merged.push({
          ...m,
          name: m.name && m.name !== m.id ? m.name : pm.name,
          pricing: pm.pricing,
          context_length: m.context_length || pm.context_length,
          capabilities: m.capabilities || pm.capabilities,
        });
      } else if (m.pricing) {
        // Real pricing came from /models itself (gateway flag or native field) — keep it.
        merged.push({ ...m });
      } else {
        // No pricing signal for this id — fall back to the free-id convention.
        const free = freeConvention(m.id);
        merged.push({ ...m, pricing: { input: free ? 0 : 1, output: free ? 0 : 1 } });
      }
    }
    // Catalogue-only models (present in /api/pricing, absent from the keyed
    // /models subset) — still part of the gateway's real catalogue.
    for (const pm of pricing?.models || []) {
      if (!seen.has(pm.id)) { merged.push(pm); seen.add(pm.id); }
    }
    return {
      ok: true,
      models: merged.map(m => ({ ...m, source: 'fetched' })),
      source: pricing ? 'official-api+pricing' : 'official-api',
    };
  }

  // Tier 2 — the pricing catalogue is a complete, authoritative list of what
  // the gateway is serving RIGHT NOW (the site's own live free count).
  if (pricing) return { ok: true, models: pricing.models.map(m => ({ ...m, source: 'fetched' })), source: 'pricing-api' };

  // Tier 3 — storefront sitemap enumeration, overlaid with the storefront's
  // embedded pricing when present, then strict website scrape. Without a live
  // pricing signal these are honest-default fallbacks: `:free` ids are free and
  // everything else defaults to paid — the storefront overlay is the one way a
  // sitemap-only provider still surfaces its real free/paid truth (Token
  // Harbour embeds `surface`/`priceIn`/`priceOut`/`isFree` rows in its /models
  // payload, so 3 free models no longer read as all-paid).
  if (sitemap) {
    const st = await tryStorefrontPricing(rec);
    if (st) {
      const bySurface = new Map(st.map((r) => [r.surface, r]));
      const seen = new Set();
      const source = 'sitemap+pricing';
      const out = sitemap.models.map((m) => {
        seen.add(m.id);
        const row = bySurface.get(m.id) || bySurface.get(m.id.replace(/:free$/i, ''));
        if (!row) return m;
        return {
          ...m,
          // Storefront truth wins: isFree → free; otherwise the real price.
          pricing: row.isFree
            ? { input: 0, output: 0 }
            : { input: row.priceIn ?? 1, output: row.priceOut ?? row.priceIn ?? 1 },
        };
      });
      // Free-tier variants the storefront lists but the sitemap omits
      // (`<vendor>/<model>:free`) are genuinely servable free models — add them.
      for (const r of st) {
        if (r.isFree && !seen.has(r.surface)) {
          out.push({ id: r.surface, name: r.surface, pricing: { input: 0, output: 0 }, context_length: null });
          seen.add(r.surface);
        }
      }
      return { ok: true, models: out.map((m) => ({ ...m, source: 'fetched' })), source };
    }
    return { ok: true, models: sitemap.models.map((m) => ({ ...m, source: 'fetched' })), source: 'sitemap' };
  }
  const storefront = await tryStorefrontPricing(rec);
  if (storefront) {
    const models = storefront.map((r) => ({
      id: r.surface,
      name: r.surface,
      pricing: r.isFree ? { input: 0, output: 0 } : { input: r.priceIn ?? 1, output: r.priceOut ?? r.priceIn ?? 1 },
      context_length: null,
    }));
    return { ok: true, models: models.map((m) => ({ ...m, source: 'fetched' })), source: 'storefront' };
  }
  const tier3 = await tryWebsiteScrape(rec);
  if (tier3) return { ok: true, models: tier3.models.map((m) => ({ ...m, source: 'fetched' })), source: tier3.source };

  return { ok: false, models: [], reason: 'No models could be fetched (API needs a key, no pricing endpoint, and the website has no model list).' };
}

// ─── Public: fetch AND persist into the record's modelSupport ───
export async function refreshCustomProviderModels(rec, key = '') {
  const result = await fetchCustomProviderModelsList(rec, key);
  if (result.ok && result.models.length) {
    rec.modelSupport = { status: 'verified', models: result.models, count: result.models.length };
    rec.integration = { status: 'metadata-only' };
  }
  return result;
}
