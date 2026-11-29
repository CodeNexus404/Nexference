// Provider Import route (Phase 4).
//
// POST /api/provider-import — execute custom/adopted provider imports from a
// workspace backup using skip or copy mode. The service revalidates the whole
// request server-side and returns only counts, mappings, warnings and
// structured errors — never raw provider records, credentials or file paths.

import { executeProviderImport } from '../providers/providerImportService.js';

export function registerProviderImportRoutes(app, { execute = executeProviderImport } = {}) {
  app.post('/api/provider-import', async (req, res) => {
    try {
      const result = await execute(req.body);
      const status = Number.isInteger(result?.httpStatus) ? result.httpStatus : (result?.ok ? 200 : 400);
      res.status(status).json(result);
    } catch {
      res.status(500).json({
        ok: false,
        error: 'Provider import failed',
        errors: [{ code: 'INTERNAL_ERROR', message: 'Provider import failed', path: 'root' }],
      });
    }
  });
}
