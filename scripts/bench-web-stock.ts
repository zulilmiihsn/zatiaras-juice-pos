// Waktu cek stok pesanan web pada beban penuh: 100 pesanan terbuka, 20 baris per pesanan.
// Jalankan: node --import tsx scripts/bench-web-stock.ts
import assert from 'node:assert/strict';
import type { DurableObjectStorage } from '@cloudflare/workers-types';
import { checkCoordinatorStock } from '../src/lib/server/webOrders/stockCheck';

const PRODUCTS = 120;
const data = new Map<string, unknown>([['inventory:mode', 'tracked']]);
for (let i = 0; i < PRODUCTS; i++) {
	data.set(`inventory:ingredient:i${i}`, 1e9);
	data.set(`inventory:product:p${i}`, {
		id: `p${i}`,
		remaining: null,
		recipe: [0, 1, 2, 3].map((n) => ({
			ingredientId: `i${(i + n) % PRODUCTS}`,
			amount: 10,
			porsi: 'reguler'
		}))
	});
}
let reads = 0;
const storage = {
	transaction: (run: (tx: unknown) => unknown) =>
		run({
			get: async (key: string) => {
				reads++;
				return structuredClone(data.get(key));
			}
		})
} as unknown as DurableObjectStorage;
const cart = (seed: number) =>
	Array.from({ length: 20 }, (_, n) => ({
		productId: `p${(seed * 7 + n) % PRODUCTS}`,
		qty: 1,
		unitPrice: 10000,
		portion: 'reguler',
		addOnIds: []
	}));

for (const open of [0, 10, 100]) {
	const body = { items: cart(0), held: Array.from({ length: open }, (_, n) => cart(n + 1)) };
	const times: number[] = [];
	for (let run = 0; run < 220; run++) {
		reads = 0;
		const start = performance.now();
		const response = await checkCoordinatorStock(storage, body);
		if (run >= 20) times.push(performance.now() - start);
		assert.deepEqual(await response.json(), { available: true });
	}
	times.sort((a, b) => a - b);
	const at = (p: number) => times[Math.floor(times.length * p)].toFixed(1);
	console.log(
		`${open} pesanan terbuka: p50 ${at(0.5)} ms, p95 ${at(0.95)} ms, ${reads} baca storage, ${(JSON.stringify(body).length / 1000).toFixed(0)} kB`
	);
}
