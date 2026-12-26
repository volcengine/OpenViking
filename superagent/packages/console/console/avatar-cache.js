// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Client-side TTL cache for Lark profiles and decoded avatar blob URLs so
// refreshes paint directly with ready bitmaps without flashing blank <img>
// elements or serving permanently stale avatars.

export const AVATAR_WAIT_MS = 200;
export const AVATAR_DECODE_WAIT_MS = 150;
export const AVATAR_CACHE_TTL_MS = 5 * 60_000;

export function waitBriefly(promise, ms = AVATAR_WAIT_MS) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  return Promise.race([
    promise.catch(() => null),
    timeout,
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

export function shouldCacheLarkProfile(profile) {
  if (!profile || typeof profile !== 'object' || profile.error) return false;
  return Boolean(profile.bot) || profile.chats?.state === 'ok';
}

export function createAvatarCache({
  ttlMs = AVATAR_CACHE_TTL_MS,
  now = Date.now,
  createObjectURL = (blob) => URL.createObjectURL(blob),
  revokeObjectURL = (url) => { try { URL.revokeObjectURL(url); } catch {} },
  decode = () => Promise.resolve(),
} = {}) {
  const profiles = new Map();
  const entries = new Map(); // key -> { src, at }
  const loads = new Map(); // key -> Promise<string>

  const isFresh = (entry) => Boolean(entry) && (now() - entry.at) < ttlMs;

  return {
    getProfile(key) {
      return profiles.get(key) ?? null;
    },
    setProfile(key, profile) {
      if (shouldCacheLarkProfile(profile)) {
        profiles.set(key, profile);
        return true;
      }
      return false;
    },
    getAvatar(key) {
      const entry = entries.get(key);
      if (!entry) return null;
      return { src: entry.src, fresh: isFresh(entry) };
    },
    hasFreshAvatar(key) {
      return isFresh(entries.get(key));
    },
    preload(key, fetcher) {
      const existing = entries.get(key);
      if (isFresh(existing)) return Promise.resolve(existing.src);
      if (!loads.has(key)) {
        const load = Promise.resolve()
          .then(() => fetcher())
          .then(async (blob) => {
            const src = createObjectURL(blob);
            await decode(src);
            const prev = entries.get(key);
            entries.set(key, { src, at: now() });
            if (prev?.src && prev.src !== src) revokeObjectURL(prev.src);
            return src;
          })
          .finally(() => {
            if (loads.get(key) === load) loads.delete(key);
          });
        loads.set(key, load);
      }
      return loads.get(key);
    },
    clear() {
      for (const { src } of entries.values()) revokeObjectURL(src);
      entries.clear();
      loads.clear();
      profiles.clear();
    },
  };
}
