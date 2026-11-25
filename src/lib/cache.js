import { config } from "../config.js";

// Tiny in-process cache for public catalog reads. It lives in one Node process:
// if you ever run several instances, replace it with Redis.
const MAX_ENTRIES = 500; // search strings are user input, so size must be bounded
const store = new Map();

export function cached(key, load) {
  const hit = store.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  // The promise itself is cached, so 100 simultaneous misses run one query.
  const value = load();
  store.delete(key);
  if (store.size >= MAX_ENTRIES) store.delete(store.keys().next().value);
  store.set(key, { value, expires: Date.now() + config.cacheTtlMs });
  value.catch(() => store.delete(key));
  return value;
}

export function clearCache() {
  store.clear();
}
