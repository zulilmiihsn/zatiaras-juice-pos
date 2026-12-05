/**
 * Pembatas laju (rate limiter) in-memory terbatas ukuran untuk endpoint telemetri
 * per-isolate Worker. Saat mencapai `maxKeys`, entri kedaluwarsa disapu dulu lalu
 * kunci tertua digusur agar konsumsi memori tetap terikat O(maxKeys).
 */

export interface BoundedRateLimiterOptions {
	readonly windowMs: number;
	readonly maxEvents: number;
	readonly maxKeys?: number;
}

export interface BoundedRateLimiter {
	isRateLimited(key: string, now?: number): boolean;
	size(): number;
}

export function createBoundedRateLimiter(options: BoundedRateLimiterOptions): BoundedRateLimiter {
	const { windowMs, maxEvents, maxKeys = 4_096 } = options;
	const buckets = new Map<string, { count: number; resetAt: number }>();

	return {
		isRateLimited(key: string, now = Date.now()): boolean {
			const current = buckets.get(key);
			if (current && now <= current.resetAt) {
				if (current.count >= maxEvents) {
					return true;
				}
				current.count += 1;
				return false;
			}

			if (!current && buckets.size >= maxKeys) {
				for (const [entryKey, entry] of buckets) {
					if (now > entry.resetAt) {
						buckets.delete(entryKey);
					}
				}
				if (buckets.size >= maxKeys) {
					const oldestKey = buckets.keys().next().value;
					if (oldestKey !== undefined) {
						buckets.delete(oldestKey);
					}
				}
			}

			buckets.set(key, { count: 1, resetAt: now + windowMs });
			return false;
		},
		size(): number {
			return buckets.size;
		}
	};
}
