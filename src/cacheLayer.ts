import { EnrichmentResult } from './types';

const memoryCache = new Map<string, EnrichmentResult>();

let cacheHits = 0;
let cacheMisses = 0;

export function getCacheStats() {
  return { cacheHits, cacheMisses };
}

export function normalizeKey(productName: string): string {
  return productName.toLowerCase().trim();
}

export async function ensureCacheTable(): Promise<void> {
  // No-op: using in-memory cache only
}

export async function writeCache(productName: string, result: EnrichmentResult): Promise<void> {
  const key = normalizeKey(productName);
  memoryCache.set(key, result);
}

export async function lookupCacheBatch(productNames: string[]): Promise<Map<string, EnrichmentResult>> {
  const results = new Map<string, EnrichmentResult>();

  for (const name of productNames) {
    const key = normalizeKey(name);
    const cached = memoryCache.get(key);
    if (cached) {
      results.set(key, cached);
      cacheHits++;
    } else {
      cacheMisses++;
    }
  }

  return results;
}
