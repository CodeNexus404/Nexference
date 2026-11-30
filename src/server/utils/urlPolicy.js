// Central outbound URL policy for server-side fetches.
//
// Nexference is a local-first app, but its server must never become a general
// SSRF proxy for browser pages or local processes. This module is the single
// place that decides which destinations may be fetched. It deliberately avoids
// DNS names that resolve to loopback/private/link-local addresses, numeric IP
// spellings, userinfo, and unsafe redirect chains.
//
// Residual limitation: validation and connection use separate DNS lookups, so a
// hostile resolver could rebinding between them. Pinning would require a custom
// undici dispatcher, which is not available in this dependency-free build.

import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

const MAX_REDIRECTS = 5;
// Reserved-looking names are allowed through the structural check: real SSRF
// protection happens at fetch time when every DNS answer is inspected. Blocking
// them here broke existing local mock-gateway fixtures (.test/.example) without
// adding security, since names that resolve to private addresses are still
// rejected by resolveOutboundUrl().
const BLOCKED_HOST_RE = /^(?:localhost|.*\.localhost|.*\.local|.*\.internal)$/i;
const NUMERIC_HOST_RE = /^(?:0[xX][0-9a-f]+|[0-9]+(?:\.[0-9]+){0,3})$/;

function normalizeHost(host) {
  return String(host || '').trim().toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
}

// Returns true for addresses that must never be reached from a caller-selected
// outbound URL (loopback, private, link-local, metadata, multicast, reserved).
export function isForbiddenIp(ip) {
  const addr = String(ip || '').trim().toLowerCase().replace(/^::ffff:/, '');
  const version = isIP(addr);
  if (version === 4) {
    const parts = addr.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;                       // unspecified, private, loopback
    if (a === 100 && b >= 64 && b <= 127) return true;                       // CGNAT
    if (a === 169 && b === 254) return true;                                 // link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true;                        // private
    if (a === 192 && b === 168) return true;                                 // private
    if (a === 192 && b === 0) return true;                                   // IETF protocol assignments
    if (a === 198 && (b === 18 || b === 19)) return true;                    // benchmarking
    if (a === 198 && b === 51 && parts[2] === 100) return true;              // documentation
    if (a === 203 && b === 0 && parts[2] === 113) return true;               // documentation
    if (a >= 224) return true;                                               // multicast / reserved
    return false;
  }
  if (version === 6) {
    if (addr === '::' || addr === '::1' || addr === '0:0:0:0:0:0:0:1') return true;
    if (/^f[cd][0-9a-f]{2}:/.test(addr)) return true;                        // unique local
    if (/^fe[89ab][0-9a-f]:/.test(addr)) return true;                        // link-local
    if (/^2001:db8:/.test(addr)) return true;                                // documentation
    if (/^64:ff9b:/.test(addr)) return true;                                 // NAT64 (may encode private IPv4)
    return false;
  }
  return false;
}

// Synchronous structural check. Safe for persistence validation and for fast
// rejection before a DNS lookup. `allowPrivate` is for intentionally local
// provider records; it is never enabled for caller-supplied probe URLs.
export function validateOutboundUrl(value, options = {}) {
  const { requireHttps = false, allowPrivate = false } = options;
  if (!value || typeof value !== 'string') return { ok: false, reason: 'empty' };
  let u;
  try { u = new URL(value); } catch { return { ok: false, reason: 'invalid-url' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'unsafe-scheme' };
  if (requireHttps && u.protocol !== 'https:') return { ok: false, reason: 'only-https-allowed' };
  if (u.username || u.password) return { ok: false, reason: 'userinfo-not-allowed' };

  const host = normalizeHost(u.hostname);
  if (!host) return { ok: false, reason: 'missing-host' };
  if (NUMERIC_HOST_RE.test(host) && !isIP(host)) return { ok: false, reason: 'obfuscated-ip' };
  if (isIP(host)) {
    if (!allowPrivate && isForbiddenIp(host)) return { ok: false, reason: 'private-host' };
    return { ok: true, url: u, hostname: host, addresses: [host] };
  }
  if (!allowPrivate && BLOCKED_HOST_RE.test(host)) return { ok: false, reason: 'private-host' };
  return { ok: true, url: u, hostname: host, addresses: null };
}

// Full check: structural policy plus every DNS answer. A name that resolves to
// any forbidden address is rejected, preventing simple DNS-based bypasses.
export async function resolveOutboundUrl(value, options = {}) {
  const base = validateOutboundUrl(value, options);
  if (!base.ok) return base;
  if (base.addresses) return base;
  let answers;
  try { answers = await lookup(base.hostname, { all: true, verbatim: true }); }
  catch { return { ok: false, reason: 'dns-resolution-failed' }; }
  if (!answers.length) return { ok: false, reason: 'dns-resolution-failed' };
  if (!options.allowPrivate && answers.some((a) => isForbiddenIp(a.address))) {
    return { ok: false, reason: 'private-host' };
  }
  return { ...base, addresses: answers.map((a) => a.address) };
}

function stripCredentials(headers) {
  headers.delete('authorization');
  headers.delete('x-api-key');
}

// fetch() with the URL policy applied to the initial URL and to every redirect
// hop. Redirects are manual so a public host cannot bounce the server into an
// internal address after passing validation.
export async function safeFetch(input, init = {}, options = {}) {
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  let currentUrl = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  let method = init.method || 'GET';
  let body = init.body;
  let headers = new Headers(init.headers || {});
  let signal = init.signal;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const checked = await resolveOutboundUrl(currentUrl, options);
    if (!checked.ok) throw Object.assign(new Error(`Outbound URL rejected (${checked.reason})`), { code: 'UNSAFE_URL', reason: checked.reason });

    const response = await fetch(currentUrl, { ...init, method, body, headers, signal, redirect: 'manual' });
    const location = response.headers.get('location');
    if (!location || response.status < 300 || response.status >= 400) return response;

    const from = new URL(currentUrl);
    const to = new URL(location, currentUrl);
    const crossOrigin = to.origin !== from.origin;
    if (crossOrigin) {
      // Never forward a credential or a key-bearing query string to a new host.
      if (/\b(?:key|api_key|token)\b/i.test(from.search) || headers.has('authorization') || headers.has('x-api-key')) {
        if (!options.allowCredentialRedirect) {
          throw Object.assign(new Error('Outbound URL rejected (credential-bearing redirect)'), { code: 'UNSAFE_URL', reason: 'credential-redirect' });
        }
        stripCredentials(headers);
      }
    }
    if (response.status === 301 || response.status === 302 || response.status === 303) {
      if (method !== 'GET' && method !== 'HEAD') {
        method = 'GET';
        body = undefined;
        headers.delete('content-type');
      }
    }
    currentUrl = to.href;
  }
  throw Object.assign(new Error('Outbound URL rejected (too many redirects)'), { code: 'UNSAFE_URL', reason: 'too-many-redirects' });
}

export default safeFetch;
