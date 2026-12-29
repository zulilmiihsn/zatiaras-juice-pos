import { browser } from '$app/environment';
import {
	clear as clearCache,
	get as getCache,
	keys as listCacheKeys,
	update as updateCache,
	del as delCache
} from 'idb-keyval';
import { cacheStore } from '$lib/utils/idbStores';
import { CACHE_TTL_MS } from '$lib/constants/cache';

// Cache configuration
export const CACHE_CONFIG = {
	// Memory cache TTL (in milliseconds)
	MEMORY_TTL: CACHE_TTL_MS.SHORT,
	// IndexedDB cache TTL (in milliseconds)
	INDEXEDDB_TTL: CACHE_TTL_MS.STANDARD,
	// Background refresh interval (in milliseconds)
	BACKGROUND_REFRESH: CACHE_TTL_MS.BACKGROUND_REFRESH,
	// Stale-while-revalidate window (in milliseconds)
	STALE_WHILE_REVALIDATE: CACHE_TTL_MS.STALE_WHILE_REVALIDATE,
	// Cache size limits
	MAX_MEMORY_ENTRIES: 100,
	MAX_INDEXEDDB_ENTRIES: 1000
};

// Cache entry interface
export interface CacheEntry<T> {
	data: T;
	timestamp: number;
	ttl: number;
	version?: string;
	etag?: string;
}

// Memory cache (fastest access)
export class MemoryCache {
	private cache = new Map<string, CacheEntry<unknown>>();
	private cleanupTimeout: number | null = null;

	constructor() {
		// Schedule cleanup only when needed
		this.scheduleCleanup();
	}

	set<T>(key: string, data: T, ttl: number = CACHE_CONFIG.MEMORY_TTL): void {
		// Remove oldest entries if cache is full
		if (this.cache.size >= CACHE_CONFIG.MAX_MEMORY_ENTRIES) {
			const oldestKey = this.cache.keys().next().value || '';
			this.cache.delete(oldestKey);
		}

		this.cache.set(key, {
			data,
			timestamp: Date.now(),
			ttl
		});

		// Schedule cleanup if not already scheduled
		if (!this.cleanupTimeout) {
			this.scheduleCleanup();
		}
	}

	get<T>(key: string): T | null {
		const entry = this.cache.get(key);
		if (!entry) return null;

		if (Date.now() - entry.timestamp > entry.ttl) {
			this.cache.delete(key);
			return null;
		}

		return entry.data as T;
	}

	has(key: string): boolean {
		return this.cache.has(key);
	}

	delete(key: string): void {
		this.cache.delete(key);
	}

	clear(): void {
		this.cache.clear();
	}

	getSize(): number {
		return this.cache.size;
	}

	private cleanup(): void {
		const now = Date.now();
		for (const [key, entry] of this.cache.entries()) {
			if (now - entry.timestamp > entry.ttl) {
				this.cache.delete(key);
			}
		}
	}

	private scheduleCleanup(): void {
		if (this.cleanupTimeout) {
			clearTimeout(this.cleanupTimeout);
		}

		this.cleanupTimeout = Number(
			setTimeout(() => {
				this.cleanup();
				this.cleanupTimeout = null;

				// Schedule next cleanup only if cache has entries
				if (this.cache.size > 0) {
					this.scheduleCleanup();
				}
			}, CACHE_TTL_MS.SHORT)
		);
	}

	destroy(): void {
		if (this.cleanupTimeout) {
			clearTimeout(this.cleanupTimeout);
			this.cleanupTimeout = null;
		}
		this.clear();
	}
}

// IndexedDB cache (persistent storage)
export class IndexedDBCache {
	async set<T>(
		key: string,
		data: T,
		ttl: number = CACHE_CONFIG.INDEXEDDB_TTL,
		guard?: () => boolean
	): Promise<void> {
		if (!browser) return;
		try {
			const entry: CacheEntry<T> = { data, timestamp: Date.now(), ttl };
			await updateCache<CacheEntry<T> | undefined>(
				key,
				(current) => (!guard || guard() ? entry : current),
				cacheStore
			);
		} catch {
			// Persistent cache is best-effort; a storage outage must not discard a valid network result.
			return;
		}
	}

	async get<T>(key: string): Promise<T | null> {
		if (!browser) return null;
		try {
			const entry = await getCache(key, cacheStore);
			if (!entry) return null;
			if (Date.now() - entry.timestamp > entry.ttl) {
				await delCache(key, cacheStore);
				return null;
			}
			return entry.data;
		} catch (error) {
			return null;
		}
	}

	async delete(key: string): Promise<void> {
		if (!browser) return;
		try {
			await delCache(key, cacheStore);
		} catch (error) {
			// Silent error handling
		}
	}

	async keys(): Promise<string[]> {
		if (!browser) return [];
		try {
			const all = await listCacheKeys(cacheStore);
			return all.filter((k): k is string => typeof k === 'string');
		} catch {
			// Best-effort IDB enumeration; falls back to in-memory keyRegistry if storage is blocked.
			return [];
		}
	}

	async clear(): Promise<void> {
		if (!browser) return;
		// Hapus seluruh data cache IndexedDB
		try {
			await clearCache(cacheStore);
		} catch (error) {
			// Silent error handling
		}
	}
}
