import { workspace } from './core/state.js';
import { Storage } from './core/storage.js';
import { PROVIDERS } from './providers/registry.js';
import { theme } from './core/theme.js';
import { applyAppearance } from './ui/appearance.js';
import { router } from './core/router.js';
import { notify } from './core/notifications.js';
import { openProviderConfig } from './components/providerConfig.js';
import { openDynamicProvider } from './ui/dynamicProvider.js';
import { toggleCommandPalette } from './components/commandPalette.js';
import { openWorkflow } from './config/workflow.js';
import { startFallbackMonitor, tickFallbackMonitor } from './config/fallbackMonitor.js';
import * as UI from './ui/app.js';
import { renderFallbackPanel, refreshFallbackChip, fbSetMaster, fbSelectClient, fbEnableForClient, fbToggleTier, fbConfigureTier, fbTestTier, fbUpdateKnobs, fbCapturePrimary, fbAddTier, fbRemoveTier, fbClearPlan } from './ui/fallbackUI.js';
import { renderIntelligenceCenter } from './ui/intelligenceCenter.js';
import { renderEcosystem } from './ui/ecosystem.js';
import { initIntegrationActions } from './ui/providerIntegrations.js';
import { initCustomProviderActions } from './ui/customProvider.js';
import { setDynamicProviderIndex } from './compatibility/clientProviderCompatibility.js';
import { getIntegrations } from './providers/integrationService.js';

// v0.2.0 composition root (client). Wires the managers, registers the six
// pages with the router, and exposes the action functions as globals so the
// inline onclick/oninput handlers in index.html keep working.

theme.apply();
// Apply accent / density / motion / text scale. The inline boot script in
// index.html already set these before first paint; this re-applies them from the
// same source of truth, which is what makes them survive a theme change.
applyAppearance();

// Register page renderers with the router.
router.register('workspace', UI.renderWorkspace);
router.register('cloud-providers', UI.renderCloudProviders);
router.register('localai', UI.renderLocalAI);
router.register('models', UI.renderModels);
router.register('clients', UI.renderClients);
router.register('configuration', UI.renderConfiguration);
router.register('playground', UI.renderPlayground);
router.register('settings', UI.renderSettings);
router.register('intelligence', renderIntelligenceCenter);
router.register('ecosystem', renderEcosystem);

// Keep the shell in sync with the active route (no flash: inline script already
// set data-page before paint; this stays consistent on every navigation).
router.onRouteChange((name) => {
  document.body.dataset.page = name;
  document.querySelectorAll('.nav-item').forEach((el) => {
    el.classList.toggle('active', el.dataset.page === name);
  });
  if (window.updateShellStatus) window.updateShellStatus();
});

function navigate(name) { router.navigate(name); }

document.addEventListener('DOMContentLoaded', async () => {
  // Clear only the retired URL key. `gw_model_custom` is an active,
  // export/import allowlisted setting and must not be wiped on boot.
  localStorage.removeItem('gw_custom_url');

  Storage.initProviderDefaults(PROVIDERS);
  await UI.fetchCachedModels();
  await UI.fetchProviderIntel();
  await UI.loadConfig();
  await UI.refreshProviderIndex();
  navigate(workspace.currentPage || 'workspace');

  // Fallback monitor — quietly probes enabled plans while a tab is open.
  startFallbackMonitor();
  window.addEventListener('nx-fallback', () => {
    if (document.body.dataset.page === 'settings') renderFallbackPanel();
    refreshFallbackChip();
    // The Workspace topology shows the ACTIVE fallback tier, so a switch has to
    // repaint it — otherwise the page keeps showing the pre-switch provider and
    // the user cannot see what auto-switch actually did.
    if (document.body.dataset.page === 'workspace' && window.renderWorkspace) window.renderWorkspace();
  });

  // Keep pulling the server cache until its startup fetch settles.
  UI.pollForModels();

  const search = document.getElementById('globalSearch');
  if (search) search.addEventListener('input', (e) => UI.filterGatewaysDebounced(e.target.value));

  // Command palette: ⌘K (mac) / Ctrl+K (others).
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      toggleCommandPalette();
    }
  });

  // v1.9.0: initialise the integration action dispatcher and keep the client
  // compatibility matrix honest by feeding it the integration adapters.
  const refreshIntegrationState = async (id) => {
    // Provider ids contain ":" so they are unsafe in CSS id selectors. Match the
    // data attribute instead, and refresh every open integration panel for this
    // provider (custom/adopted detail modals share the same renderer).
    const hosts = Array.from(document.querySelectorAll('[data-intg-host]'))
      .filter((h) => !id || h.dataset.intgProvider === id);
    if (hosts.length) {
      try {
        const { integrationSectionHTML } = await import('./ui/providerIntegrations.js');
        for (const h of hosts) {
          const providerId = id || h.dataset.intgProvider;
          if (!providerId) continue;
          try { h.innerHTML = await integrationSectionHTML(providerId); } catch { /* keep last render */ }
        }
      } catch { /* non-fatal */ }
    }
    try {
      const intgs = await getIntegrations();
      const idx = {};
      for (const r of intgs) idx[r.providerId] = { adapterType: r.adapterType, name: r.name };
      setDynamicProviderIndex(idx);
    } catch { /* non-fatal */ }
  };
  initIntegrationActions(refreshIntegrationState);
  initCustomProviderActions();
  refreshIntegrationState();
});

// Expose action functions as globals for inline handlers in index.html.
const GLOBALS = {
  navigate,
  refreshAllModels: UI.refreshAllModels,
  refreshProviderModels: UI.refreshProviderModels,
  fetchCustomProviderModelsSilent: UI.fetchCustomProviderModelsSilent,
  testConnection: UI.testConnection,
  handleApply: UI.handleApply,
  togglePaid: UI.togglePaid,
  pick: UI.pick,
  setKey: UI.setKey,
  chooseModel: UI.chooseModel,
  setModel: UI.setModel,
  setFmt: UI.setFmt,
  setCustomUrl: UI.setCustomUrl,
  setCustomModel: UI.setCustomModel,
  filterGatewaysDebounced: UI.filterGatewaysDebounced,
  openConfigFolder: UI.openConfigFolder,
  closeConfigModal: UI.closeConfigModal,
  copyConfigText: UI.copyConfigText,
  copyJSON: UI.copyJSON,
  clearTerm: UI.clearTerm,
  // v0.2.0 pages / workflow
  renderWorkspace: UI.renderWorkspace,
  refreshWorkspace: UI.refreshWorkspace,
  renderProviders: UI.renderProviders,
  renderConfiguration: UI.renderConfiguration,
  renderLocalAI: UI.renderLocalAI,
  renderClients: UI.renderClients,
  renderSettings: UI.renderSettings,
  cfgSelectClient: UI.cfgSelectClient,
  cfgSelectProvider: UI.cfgSelectProvider,
  cfgSelectModel: UI.cfgSelectModel,
  cfgTogglePaid: UI.cfgTogglePaid,
  cfgGenerate: UI.cfgGenerate,
  cfgApply: UI.cfgApply,
  createProfile: UI.createProfile,
  applyProfile: UI.applyProfile,
  deleteProfile: UI.deleteProfile,
  renameProfilePrompt: UI.renameProfilePrompt,
  duplicateProfile: UI.duplicateProfile,
  exportProfile: UI.exportProfile,
  exportAllProfiles: UI.exportAllProfiles,
  importProfileFile: UI.importProfileFile,
  importWorkspaceFile: UI.importWorkspaceFile,
  exportWorkspace: UI.exportWorkspace,
  reviewWorkspaceRecovery: UI.reviewWorkspaceRecovery,
  openWorkspaceRecoveryDetails: UI.openWorkspaceRecoveryDetails,
  retryWorkspaceRecoveryUi: UI.retryWorkspaceRecoveryUi,
  rollbackWorkspaceRecoveryUi: UI.rollbackWorkspaceRecoveryUi,
  removeImportedWorkspaceUi: UI.removeImportedWorkspaceUi,
  dismissWorkspaceRecoveryUi: UI.dismissWorkspaceRecoveryUi,
  saveCurrentAsProfileFromCfg: UI.saveCurrentAsProfileFromCfg,
  setCfgTab: UI.setCfgTab,
  renderCompatibility: UI.renderCompatibility,
  openCompatibilityExplorer: UI.openCompatibilityExplorer,
  setTheme: UI.setTheme,
  cycleTheme: UI.cycleTheme,
  workspaceQuickTest: UI.workspaceQuickTest,
  toggleSidebar: UI.toggleSidebar,
  // v0.3.0
  renderCloudProviders: UI.renderCloudProviders,
  renderModels: UI.renderModels,
  useModel: UI.useModel,
  fetchProviderIntel: UI.fetchProviderIntel,
  fetchProviderSilent: UI.fetchProviderSilent,
  refreshProviderIntelligence: UI.refreshProviderIntelligence,
  openProviderIntelligence: UI.openProviderIntelligence,
  openProviderChangesModal: UI.openProviderChangesModal,
  renderPlayground: UI.renderPlayground,
  openProviderConfig: openProviderConfig,
  openDynamicProvider: openDynamicProvider,
  toggleCommandPalette: toggleCommandPalette,
  openWorkflow: openWorkflow,
  updateShellStatus: UI.updateShellStatus,
  openHealthModal: UI.openHealthModal,
  openActivityModal: UI.openActivityModal,
  loadBackups: UI.loadBackups,
  backupToggleSelectMode: UI.backupToggleSelectMode,
  backupRowClick: UI.backupRowClick,
  backupToggleOne: UI.backupToggleOne,
  backupToggleAll: UI.backupToggleAll,
  backupClearSelection: UI.backupClearSelection,
  deleteSelectedBackups: UI.deleteSelectedBackups,
  refreshConfigStatus: UI.refreshConfigStatus,
  viewCurrentConfig: UI.viewCurrentConfig,
  openBackupView: UI.openBackupView,
  restoreBackupAction: UI.restoreBackupAction,
  deleteBackupAction: UI.deleteBackupAction,
  dismissExternalChange: UI.dismissExternalChange,
  discardDraftAndRefresh: UI.discardDraftAndRefresh,
  loadActivityCfg: UI.loadActivityCfg,
  // v1.2.0 fallback (auto-switch)
  renderFallbackPanel,
  refreshFallbackChip,
  fbSetMaster,
  fbSelectClient,
  fbEnableForClient,
  fbToggleTier,
  fbConfigureTier,
  fbTestTier,
  fbUpdateKnobs,
  fbCapturePrimary,
  fbAddTier,
  fbRemoveTier,
  fbClearPlan,
  runFallbackTick: tickFallbackMonitor,
  notifyToast: (msg, type) => notify.toast(msg, type || 'error'),
};
Object.entries(GLOBALS).forEach(([name, fn]) => { window[name] = fn; });
