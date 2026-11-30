// Storage layer — typed wrapper over localStorage for all Nexference
// preferences (API keys, selected models, paid-toggle, custom-gateway format,
// active page, theme, and configuration profiles). Centralising the persistence
// shape keeps it in one place and mockable for future milestones.
//
// Security note: raw API keys are stored only in localStorage under gw_key_<id>
// (the architecture's existing, explicit choice). Profiles store provider/model
// references only — never secrets.
import { buildSingleExport, buildBundleExport, parseProfileDocument } from './profilePortability.js';

const KEY = (id) => `gw_key_${id}`;
const BASEURL = (id) => `gw_baseurl_${id}`;
const MODEL = (id) => `gw_model_${id}`;
const PAID = (id) => `gw_paid_${id}`;
// Per-provider "last refreshed" timestamps. These are browser-local so the
// card's "· checked" row remains correct after the dashboard server restarts,
// even for custom/adopted providers whose last model fetch the server does not
// persist. Only non-sensitive ISO timestamps are stored.
const REFRESHED = (id) => `nx_refreshed_${id}`;
const CUSTOM_FORMAT = 'gw_custom_format';
// The two supported Custom Gateway shapes. Anything else (missing, old
// "openai-compatible" spelling, or hand-edited localStorage) is normalized to a
// known value before the UI reads it, so a selector can never render with no
// option chosen.
const normalizeCustomFormat = (val) => {
  const v = String(val || '').trim().toLowerCase();
  return (v === 'openai' || v === 'openai-compatible') ? 'openai' : 'anthropic';
};
const PAGE = 'nx_page';
const THEME = 'nx_theme';
// Appearance preferences. All are cosmetic and local-only, so they live in the
// same localStorage bucket as everything else — nothing here leaves the device.
const ACCENT = 'nx_accent';
const DENSITY = 'nx_density';
const MOTION = 'nx_motion';

// The accent palette offered in Settings. Keys map to CSS custom properties set
// on <html>; see ACCENT_VARS in ui/appearance.js for the resolved values.
const ACCENTS = ['indigo', 'azure', 'teal', 'violet', 'amber', 'rose'];
const INTEL_PERIOD = 'nx_intel_period';
const SIDEBAR = 'nx_sidebar';
const PROFILE = (id) => `nx_profile_${id}`;
const PROFILES_INDEX = 'nx_profiles';
const APPLIED = 'nx_applied';

export const Storage = {
  getKey(id) {
    return localStorage.getItem(KEY(id)) || '';
  },
  setKey(id, val) {
    localStorage.setItem(KEY(id), val);
  },
  removeKey(id) {
    localStorage.removeItem(KEY(id));
  },
  getBaseUrl(id) {
    return localStorage.getItem(BASEURL(id)) || '';
  },
  setBaseUrl(id, val) {
    localStorage.setItem(BASEURL(id), val);
  },
  removeBaseUrl(id) {
    localStorage.removeItem(BASEURL(id));
  },
  getModel(id) {
    return localStorage.getItem(MODEL(id)) || '';
  },
  setModel(id, val) {
    localStorage.setItem(MODEL(id), val);
  },
  getPaid(id) {
    return localStorage.getItem(PAID(id)) === '1';
  },
  setPaid(id, val) {
    const on = val === true || val === '1';
    localStorage.setItem(PAID(id), on ? '1' : '0');
  },
  getProviderRefreshedAt(id) {
    const raw = localStorage.getItem(REFRESHED(id));
    const ms = Date.parse(raw || '');
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  },
  setProviderRefreshedAt(id, iso = new Date().toISOString()) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const normalized = new Date(ms).toISOString();
    localStorage.setItem(REFRESHED(id), normalized);
    return normalized;
  },
  // Cards may have both a server timestamp (provider intelligence / record
  // update) and a browser-local refresh stamp. Show whichever is newer so a
  // refresh in this browser wins, while a newer server-side check still wins
  // when another session refreshed the same provider.
  latestProviderRefreshAt(id, fallbackIso) {
    const localMs = Date.parse(this.getProviderRefreshedAt(id) || '');
    const fallbackMs = Date.parse(fallbackIso || '');
    if (Number.isFinite(localMs) && (!Number.isFinite(fallbackMs) || localMs >= fallbackMs)) {
      return new Date(localMs).toISOString();
    }
    return Number.isFinite(fallbackMs) ? new Date(fallbackMs).toISOString() : null;
  },
  getCustomFormat() {
    return normalizeCustomFormat(localStorage.getItem(CUSTOM_FORMAT));
  },
  setCustomFormat(val) {
    const format = normalizeCustomFormat(val);
    localStorage.setItem(CUSTOM_FORMAT, format);
    return format;
  },

  // Active page (persisted so a refresh restores the correct view)
  getPage() {
    return localStorage.getItem(PAGE) || 'workspace';
  },
  setPage(val) {
    localStorage.setItem(PAGE, val);
  },

  // Intelligence Center selected trend period (persisted across navigations)
  getIntelPeriod() {
    return localStorage.getItem(INTEL_PERIOD) || '7d';
  },
  setIntelPeriod(val) {
    localStorage.setItem(INTEL_PERIOD, val);
  },

  // Theme: 'dark' | 'light' | 'system'
  getTheme() {
    return localStorage.getItem(THEME) || 'dark';
  },
  setTheme(val) {
    localStorage.setItem(THEME, val);
  },

  // ── Appearance preferences ──
  // `prefs()` returns a complete, validated object so callers never have to guard
  // against a missing or hand-edited localStorage value. Unknown stored values
  // fall back to the default rather than rendering an unusable control.
  getAccent() {
    const v = localStorage.getItem(ACCENT) || '';
    return ACCENTS.includes(v) ? v : 'indigo';
  },
  setAccent(v) {
    if (ACCENTS.includes(v)) localStorage.setItem(ACCENT, v);
  },
  getDensity() {
    const v = localStorage.getItem(DENSITY) || '';
    return ['comfortable', 'compact'].includes(v) ? v : 'comfortable';
  },
  setDensity(v) {
    if (['comfortable', 'compact'].includes(v)) localStorage.setItem(DENSITY, v);
  },
  getMotion() {
    return localStorage.getItem(MOTION) === 'reduced' ? 'reduced' : 'full';
  },
  setMotion(v) {
    localStorage.setItem(MOTION, v === 'reduced' ? 'reduced' : 'full');
  },

  // Sidebar collapse state: 'collapsed' | 'expanded'
  getSidebar() {
    return localStorage.getItem(SIDEBAR) || 'expanded';
  },
  setSidebar(val) {
    localStorage.setItem(SIDEBAR, val);
  },

  // Profiles — index of ids, plus one record each (references only, no secrets)
  listProfiles() {
    try { return JSON.parse(localStorage.getItem(PROFILES_INDEX) || '[]'); }
    catch { return []; }
  },
  getProfile(id) {
    try { return JSON.parse(localStorage.getItem(PROFILE(id)) || 'null'); }
    catch { return null; }
  },
  saveProfile(profile) {
    const list = this.listProfiles().filter((p) => p.id !== profile.id);
    list.push({ id: profile.id, name: profile.name });
    localStorage.setItem(PROFILES_INDEX, JSON.stringify(list));
    localStorage.setItem(PROFILE(profile.id), JSON.stringify(profile));
    return profile;
  },
  deleteProfile(id) {
    const list = this.listProfiles().filter((p) => p.id !== id);
    localStorage.setItem(PROFILES_INDEX, JSON.stringify(list));
    localStorage.removeItem(PROFILE(id));
  },
  renameProfile(id, name) {
    const full = this.getProfile(id);
    if (!full) return null;
    full.name = name;
    this.saveProfile(full);
    return full;
  },
  duplicateProfile(id) {
    const full = this.getProfile(id);
    if (!full) return null;
    const copy = { ...full, id: 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), name: full.name + ' (copy)' };
    return this.saveProfile(copy);
  },
  // Export a single profile as a portable object (references only — never keys).
  exportProfile(id) {
    const full = this.getProfile(id);
    if (!full) return null;
    return buildSingleExport(full);
  },
  // Export every profile at once as a versioned bundle (references only).
  exportAllProfiles() {
    const list = this.listProfiles();
    return buildBundleExport(list.map((p) => this.getProfile(p.id)).filter(Boolean));
  },
  // Strict single-profile import for programmatic callers. File imports must go
  // through the preview/confirm flow in the UI; a bundle is refused here so no
  // caller can silently write multiple profiles.
  importProfile(obj) {
    const parsed = parseProfileDocument(obj);
    if (!parsed.ok || parsed.format === 'bundle' || !parsed.profiles.length) return null;
    return this.saveProfile(parsed.profiles[0]);
  },

  // Applied configuration metadata (client/provider/model/appliedAt/status).
  // Deliberately stores NO secrets — only non-sensitive references.
  getApplied() {
    try { return JSON.parse(localStorage.getItem(APPLIED) || 'null'); }
    catch { return null; }
  },
  setApplied(obj) {
    localStorage.setItem(APPLIED, JSON.stringify(obj));
    return obj;
  },
  clearApplied() {
    localStorage.removeItem(APPLIED);
  },

  // Workspace export needs to enumerate browser-local keys so it can select
  // only the allowlisted gateway settings. Callers must filter before reading;
  // no secret value is ever fetched by the export collector.
  listLocalStorageKeys() {
    const keys = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (typeof key === 'string') keys.push(key);
      }
    } catch { /* storage unavailable */ }
    return keys;
  },
  readLocalStorageValue(key) {
    try { return localStorage.getItem(key); }
    catch { return null; }
  },

  // Seed defaults for every provider on first load (mirrors the original loop).
  initProviderDefaults(providers) {
    providers.forEach((p) => {
      if (!localStorage.getItem(KEY(p.id))) localStorage.setItem(KEY(p.id), p.defaultKey);
      if (!localStorage.getItem(MODEL(p.id))) localStorage.setItem(MODEL(p.id), '');
    });
  },
};
