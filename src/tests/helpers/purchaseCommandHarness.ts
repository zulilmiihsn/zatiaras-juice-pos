import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { D1Database } from '@cloudflare/workers-types';
import { PurchaseUseCaseError } from '../../lib/server/purchaseUseCase';
import { POST as PURCHASE } from '../../routes/api/bahan/purchase/+server';

export function createPurchaseTestSession() {
	return {
		id: 'session-pemilik-berau',
		userId: 'pemilik-1',
		username: 'pemilik',
		role: 'pemilik',
		branch: 'berau',
		createdAt: 0,
		expiresAt: Date.now() + 60_000,
		unlockedPages: [],
		unlockExpiresAt: 0
	};
}

export type PurchaseTestSession = ReturnType<typeof createPurchaseTestSession>;

export function createPurchaseHarness(db: D1Database) {
	const bahanIds: string[] = [];
	const mutasiIds: string[] = [];
	const kasIds: string[] = [];

	async function count(table: string, extra = '', ...args: (string | number | null)[]) {
		const row = (await db
			.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE cabang_id = ? ${extra}`)
			.bind('berau', ...args)
			.first()) as { n?: number } | null;
		return Number(row?.n ?? 0);
	}

	async function seedBahan(stock: number) {
		const id = `bahan-${randomUUID()}`;
		await db
			.prepare(
				`INSERT INTO bahan (id, cabang_id, nama, satuan, tipe_satuan, isi_per_kemasan,
					satuan_beli, kategori, stok_saat_ini, ambang_stok, yield_persen,
					biaya_per_satuan, jumlah_beli_terakhir, biaya_beli_terakhir)
				 VALUES (?, 'berau', 'Gula', 'gram', 'berat', 1000, 'kg', 'Bahan Baku', ?, 0, 100, 0, 0, 0)`
			)
			.bind(id, stock)
			.run();
		bahanIds.push(id);
		return id;
	}

	async function stockOf(bahanId: string) {
		const row = (await db
			.prepare(`SELECT stok_saat_ini AS s FROM bahan WHERE cabang_id = 'berau' AND id = ?`)
			.bind(bahanId)
			.first()) as { s?: number } | null;
		return row?.s;
	}

	function baseInput(bahanId: string, operationKey: string) {
		return {
			bahan_id: bahanId,
			arah: 'tambah' as const,
			jumlah: 1,
			satuan: 'kg',
			catatan: 'Kulakan 1 kg',
			operation_key: operationKey,
			kas: {
				nominal: 20000,
				metode_bayar: 'tunai',
				jenis: 'beban_usaha',
				deskripsi: 'Kulakan gula'
			},
			update_hpp: true
		};
	}

	async function expectStatus(run: () => unknown, status: number) {
		await assert.rejects(
			async () => run(),
			(error: unknown) => error instanceof PurchaseUseCaseError && error.status === status
		);
	}

	function track(result: { mutasi_id: string; kas_id: string | null }) {
		mutasiIds.push(result.mutasi_id);
		if (result.kas_id) kasIds.push(result.kas_id);
	}

	function trackMutasiId(id: string) {
		mutasiIds.push(id);
	}

	async function cleanup() {
		for (const id of kasIds) {
			await db.prepare(`DELETE FROM buku_kas WHERE cabang_id = 'berau' AND id = ?`).bind(id).run();
		}
		for (const id of mutasiIds) {
			await db
				.prepare(`DELETE FROM bahan_mutasi WHERE cabang_id = 'berau' AND id = ?`)
				.bind(id)
				.run();
		}
		for (const id of bahanIds) {
			await db.prepare(`DELETE FROM bahan WHERE cabang_id = 'berau' AND id = ?`).bind(id).run();
		}
	}

	return {
		count,
		seedBahan,
		stockOf,
		baseInput,
		expectStatus,
		track,
		trackMutasiId,
		cleanup
	};
}

export type PurchaseHarness = ReturnType<typeof createPurchaseHarness>;

// 8. Route: kasir/foreign branch ditolak 403, tanpa sesi 401 sebelum mutasi.
export async function assertPurchaseRouteGuards(
	db: D1Database,
	session: PurchaseTestSession,
	harness: PurchaseHarness,
	bahanId: string
): Promise<void> {
	const routeEvent = (role: string | null, requestBranch = 'berau') => ({
		request: new Request('https://test.invalid/api/bahan/purchase', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				branch: requestBranch,
				payload: harness.baseInput(bahanId, randomUUID())
			})
		}),
		locals: {
			authSession: role === null ? null : { ...session, role, userId: `${role}-1`, username: role }
		},
		platform: { env: { DB_SAMARINDA_GROUP: db, DB_BERAU_GROUP: db } }
	});
	await assert.rejects(
		// @ts-expect-error harness event minimal untuk guard peran
		() => PURCHASE(routeEvent('kasir')),
		(error: { status?: number }) => error.status === 403
	);
	const beforeRoute = {
		m: await harness.count('bahan_mutasi'),
		k: await harness.count('buku_kas')
	};
	await assert.rejects(
		// @ts-expect-error harness event minimal untuk guard sesi
		() => PURCHASE(routeEvent(null)),
		(error: { status?: number }) => error.status === 401
	);
	await assert.rejects(
		// @ts-expect-error harness event minimal untuk guard cabang
		() => PURCHASE(routeEvent('pemilik', 'samarinda')),
		(error: { status?: number }) => error.status === 403
	);
	await assert.rejects(
		// @ts-expect-error harness event minimal; admin tidak mendapat tenant purchase baru
		() => PURCHASE(routeEvent('admin', 'samarinda')),
		(error: { status?: number }) => error.status === 403
	);
	assert.equal(await harness.count('bahan_mutasi'), beforeRoute.m);
	assert.equal(await harness.count('buku_kas'), beforeRoute.k);
	// Permission admin existing pada cabang sesi sendiri tetap sah.
	// @ts-expect-error harness event minimal untuk actual handler
	const adminResponse = await PURCHASE(routeEvent('admin'));
	assert.equal(adminResponse.status, 200);
	harness.track((await adminResponse.json()) as { mutasi_id: string; kas_id: string | null });
}
