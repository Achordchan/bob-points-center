export function parseNavHash(rawHash, validPageKeys) {
  const keys = validPageKeys instanceof Set ? validPageKeys : new Set(validPageKeys || []);
  const raw = String(rawHash || '').replace(/^#\/?/, '').trim();
  if (!raw) return { key: 'dashboard', tab: '' };
  try {
    const [rawKey = '', rawTab = ''] = raw.split('/').map((part) => decodeURIComponent(part || '').trim());
    const key = keys.has(rawKey) ? rawKey : 'dashboard';
    const tab = keys.has(rawKey) ? rawTab : '';
    return { key, tab };
  } catch {
    return { key: 'dashboard', tab: '' };
  }
}

export function buildNavHash(key, tab = '', validPageKeys) {
  const keys = validPageKeys instanceof Set ? validPageKeys : new Set(validPageKeys || []);
  const safeKey = keys.has(key) ? key : 'dashboard';
  const safeTab = String(tab || '').trim();
  return safeTab ? `#${encodeURIComponent(safeKey)}/${encodeURIComponent(safeTab)}` : `#${encodeURIComponent(safeKey)}`;
}

export function resolveTabKey(initialTab, validKeys, fallbackKey = '') {
  const list = Array.isArray(validKeys) ? validKeys : [];
  const candidate = String(initialTab || '').trim();
  if (candidate && list.includes(candidate)) return candidate;
  if (fallbackKey && list.includes(fallbackKey)) return fallbackKey;
  return list[0] || '';
}
