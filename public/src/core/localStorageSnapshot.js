// Phase 5 localStorage snapshot helper — deliberately narrow. It only touches
// keys handed to it by callers that have already applied an explicit allowlist.
// No enumeration, no clear(), and no credential-shaped key is ever discovered
// or removed here.

function read(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') throw new Error('Missing localStorage reader');
  return storage.getItem(key);
}

// Capture the exact prior value of each affected key. `null` means the key did
// not exist, which lets restore remove only keys this import created.
export function captureLocalStorageValues(keys, storage) {
  const unique = [...new Set((Array.isArray(keys) ? keys : []).filter((key) => typeof key === 'string' && key))];
  const snapshot = {};
  const errors = [];
  for (const key of unique) {
    try {
      snapshot[key] = read(storage, key);
    } catch (error) {
      errors.push(`Could not snapshot ${key}: ${error?.message || error}`);
    }
  }
  return { snapshot, errors, keys: unique };
}

export function restoreLocalStorageValues(snapshot, storage) {
  if (!storage || typeof storage.setItem !== 'function' || typeof storage.removeItem !== 'function') {
    return { ok: false, errors: ['Missing localStorage writer'] };
  }
  const errors = [];
  for (const [key, value] of Object.entries(snapshot || {})) {
    try {
      if (value === null || value === undefined) storage.removeItem(key);
      else storage.setItem(key, value);
    } catch (error) {
      errors.push(`Could not restore ${key}: ${error?.message || error}`);
    }
  }
  const verified = Object.entries(snapshot || {}).every(([key, value]) => {
    try {
      const current = storage.getItem(key);
      return current === (value === null || value === undefined ? null : String(value));
    } catch {
      return false;
    }
  });
  return { ok: errors.length === 0 && verified, verified, errors };
}
