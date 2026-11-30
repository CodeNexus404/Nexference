import { getProviderAdapter } from '../providers/providerAdapter.js';
import { validateOutboundUrl } from '../utils/urlPolicy.js';

// Test-connection route. Delegates the dialect-specific probe to the matching
// Provider Adapter. The response contract (status + raw body) is preserved;
// credentials now travel in a POST body instead of the query string, while the
// legacy GET form remains for backward compatibility.

function publicError(err) {
  if (err?.code === 'UNSAFE_URL') return 'Destination URL is not allowed.';
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return 'No response from the provider before the probe deadline.';
  }
  return 'Connection test failed.';
}

async function testHandler(req, res) {
  const input = req.method === 'POST' ? (req.body || {}) : (req.query || {});
  const { url, key, format = 'anthropic', model, auth = 'x-api-key' } = input;
  if (!url || !key) return res.status(400).json({ error: 'Missing url or key' });

  const checked = validateOutboundUrl(url);
  if (!checked.ok) return res.status(400).json({ error: 'Destination URL is not allowed.', reason: checked.reason });

  try {
    const adapter = getProviderAdapter({ format });
    const result = await adapter.testConnection({ url, key, model, auth });
    res.json(result);
  } catch (err) {
    res.json({
      status: 0,
      timedOut: err?.name === 'TimeoutError' || err?.name === 'AbortError',
      error: publicError(err),
    });
  }
}

export function registerTestRoutes(app) {
  app.get('/api/test', testHandler);
  app.post('/api/test', testHandler);
}
