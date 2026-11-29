// Storage layer — typed wrapper over localStorage for all Nexference
// preferences (API keys, selected models, paid-toggle, custom-gateway format,
// active page, theme, and configuration profiles). Centralising the persistence
// shape keeps it in one place and mockable for future milestones.
//
// Security note: raw API keys are stored only in localStorage under gw_key_<id>
// (the architecture's existing, explicit choice). Profiles store provider/model
// references only — never secrets.
const KEY = (id) => `gw_key_${id}`;
const BASEURL = (id) => `gw_baseurl_${id}`;
const MODEL = (id) => `gw_model_${id}`;
const PAID = (id) => `gw_paid_${id}`;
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
    return { kind: 'nexference-profile', version: 1, profile: full };
  },
  // Export every profile at once (bulk backup).
  exportAllProfiles() {
    const list = this.listProfiles();
    return { kind: 'nexference-profile-bundle', version: 1, profiles: list.map((p) => this.getProfile(p.id)).filter(Boolean) };
  },
  // Import a profile object. If no id is present, one is minted; name collisions
  // are avoided by appending a suffix. Returns the stored profile.
  importProfile(obj) {
    const src = obj?.profile || obj;
    if (!src || !src.name) return null;
    // Imported IDs land in inline JS handlers. Never trust an arbitrary value
    // from a profile file; mint a safe ID for anything outside our own shape.
    const safeId = typeof src.id === 'string' && /^p_[A-Za-z0-9_-]+$/.test(src.id) ? src.id : null;
    const id = safeId && !this.getProfile(safeId)
      ? safeId
      : 'p_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    return this.saveProfile({ ...src, id });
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

  // Seed defaults for every provider on first load (mirrors the original loop).
  initProviderDefaults(providers) {
    providers.forEach((p) => {
      if (!localStorage.getItem(KEY(p.id))) localStorage.setItem(KEY(p.id), p.defaultKey);
      if (!localStorage.getItem(MODEL(p.id))) localStorage.setItem(MODEL(p.id), '');
    });
  },
};
