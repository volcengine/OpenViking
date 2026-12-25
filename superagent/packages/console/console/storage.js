// Storage can be disabled by browser policy. Keep this tab usable in that case.
export function browserStorage(getStorage = () => globalThis.localStorage) {
  const fallback = new Map();
  return {
    getItem(key) {
      if (fallback.has(key)) return fallback.get(key);
      try { return getStorage()?.getItem(key) ?? null; } catch { return null; }
    },
    setItem(key, value) {
      try {
        getStorage().setItem(key, value);
        fallback.delete(key);
      } catch { fallback.set(key, value); }
    },
    removeItem(key) {
      try {
        getStorage().removeItem(key);
        fallback.delete(key);
      } catch { fallback.set(key, null); }
    },
  };
}

export const storage = browserStorage();
