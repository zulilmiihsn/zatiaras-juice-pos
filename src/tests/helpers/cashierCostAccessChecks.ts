import assert from 'node:assert/strict';
import { GET as bahan } from '../../routes/api/bahan/+server';
import { GET as mutasi } from '../../routes/api/bahan-mutasi/+server';
import { GET as stats } from '../../routes/api/dashboard/stats/+server';
import { GET as weekly } from '../../routes/api/dashboard/weekly/+server';
import { GET as hpp } from '../../routes/api/hpp-settings/+server';
import { GET as resep } from '../../routes/api/resep-produk/+server';
import { GET as shifts } from '../../routes/api/sesi-toko/+server';
import { GET as transaksi } from '../../routes/api/transaksi-kasir/+server';
import { buildReportContext } from '../../lib/server/ai/reportContextBuilder';
import { createTestD1 } from './testD1';

export async function checkCashierCostAccess() {
	const { db, close } = await createTestD1();
	try {
		await db.batch([
			db.prepare(`INSERT INTO pengaturan_hpp (id,cabang_id,gaji_bulanan)
				VALUES ('samarinda:default','samarinda',6000000)`),
			db.prepare(`INSERT INTO pengaturan (id,cabang_id,pin,halaman_terkunci)
				VALUES ('page-lock','samarinda','8642','["laporan"]')`),
			db.prepare(`INSERT INTO bahan (id,cabang_id,nama,biaya_per_satuan,biaya_beli_terakhir,jumlah_beli_terakhir)
				VALUES ('b','samarinda','Gula',200,20000,100)`),
			db.prepare(`INSERT INTO bahan_mutasi (id,cabang_id,bahan_id,delta_jumlah,stok_setelah,sumber,catatan)
				VALUES ('m','samarinda','b',100,100,'purchase','Belanja Rp 20.000'),
				('m-note','samarinda','b',1,101,'manual','Koreksi stok')`),
			db.prepare(
				`INSERT INTO produk (id,cabang_id,nama,harga) VALUES ('p','samarinda','Teh',5000)`
			),
			db.prepare(`INSERT INTO resep_produk (id,cabang_id,produk_id,bahan_id,porsi,jumlah_per_item,jumlah_dasar_per_item)
				VALUES ('r','samarinda','p','b','reguler',10,10)`),
			db.prepare(`INSERT INTO buku_kas (id,cabang_id,waktu,sumber,tipe,jenis,nominal,transaction_id,stock_policy_mode,stock_policy_revision)
				VALUES ('k','samarinda','2026-09-25T00:00:00.000Z','pos','in','pendapatan_usaha',5000,'tx','tracked',0)`),
			db.prepare(`INSERT INTO transaksi_kasir (id,cabang_id,buku_kas_id,produk_id,jumlah,nominal,harga,transaction_id,nominal_hpp,snapshot_hpp)
				VALUES ('t','samarinda','k','p',1,5000,5000,'tx',2000,'{"unitCost":200}')`),
			db.prepare(`INSERT INTO ringkasan_penjualan_harian (id,cabang_id,tanggal_penjualan,total_hpp)
				VALUES ('d','samarinda','2026-09-25',2000)`),
			db.prepare(`INSERT INTO sesi_toko (id,cabang_id,waktu_buka,waktu_tutup,is_active,kas_awal)
				VALUES ('old','samarinda','2026-09-23T00:00:00Z','2026-09-23T10:00:00Z',0,0),
				('today','samarinda','2026-09-24T17:00:00Z','2026-09-24T18:00:00Z',0,0),
				('active','samarinda','2026-09-24T00:00:00Z',NULL,1,1000)`)
		]);
		const event = (path: string, role = 'kasir', unlockedPages: string[] = []) =>
			({
				url: new URL(path, 'https://test.invalid'),
				locals: {
					authSession: {
						id: 'cashier-cost-test',
						userId: 'cashier',
						username: 'kasir',
						branch: 'samarinda',
						role,
						createdAt: Date.now(),
						expiresAt: Date.now() + 60_000,
						unlockedPages,
						unlockExpiresAt: Date.now() + 60_000
					}
				},
				platform: { env: { DB_SAMARINDA_GROUP: db } }
			}) as never;
		const dates = 'start=2026-09-25T00:00:00Z&end=2026-09-25T01:00:00Z';
		const checks = await Promise.allSettled([
			(async () => {
				await assert.rejects(async () => hpp(event('/api/hpp-settings')), { status: 403 });
				const [row] = await (await hpp(event('/api/hpp-settings', 'pemilik'))).json();
				assert.equal(row.gaji_bulanan, 6000000);
			})(),
			(async () => {
				const [row] = await (await bahan(event('/api/bahan?limit=500'))).json();
				assert.equal(row.jumlah_beli_terakhir, 100);
				assert.equal(row.cabang_id, 'samarinda');
				assert.equal(
					'biaya_per_satuan' in row || 'biaya_beli_terakhir' in row,
					false,
					'stock omits costs'
				);
				const [owner] = await (await bahan(event('/api/bahan', 'pemilik'))).json();
				assert.equal(owner.biaya_per_satuan, 200);
				assert.equal(owner.biaya_beli_terakhir, 20000);
			})(),
			(async () => {
				const rows = (await (await mutasi(event('/api/bahan-mutasi'))).json()) as Array<
					Record<string, unknown>
				>;
				assert.equal(rows.find(({ id }) => id === 'm')?.catatan, null, 'purchase note omits cost');
				assert.equal(rows.find(({ id }) => id === 'm-note')?.catatan, 'Koreksi stok');
				const [row] = await (await resep(event('/api/resep-produk?produk_id=p'))).json();
				assert.equal(row.jumlah_dasar_per_item, 10);
			})(),
			(async () => {
				const path = '/api/transaksi-kasir?transaction_id=tx';
				const [row] = await (await transaksi(event(path))).json();
				assert.equal(row.nominal, 5000);
				assert.equal('snapshot_hpp' in row || 'nominal_hpp' in row, false, 'receipt omits HPP');
				const { data: paged } = await (await transaksi(event(path + '&pagination=cursor'))).json();
				assert.deepEqual(paged, [row]);
				const [owner] = await (await transaksi(event(path, 'pemilik'))).json();
				assert.equal(owner.nominal_hpp, 2000);
				assert.ok(owner.snapshot_hpp);
			})(),
			(async () => {
				const {
					summary: [daily]
				} = await (await stats(event('/api/dashboard/stats?' + dates))).json();
				const [week] = await (await weekly(event('/api/dashboard/weekly?' + dates))).json();
				assert.equal(daily.tanggal_penjualan, '2026-09-25');
				assert.equal('total_hpp' in daily || 'total_hpp' in week, false, 'dashboard omits HPP');
			})(),
			(async () => {
				const path = '/api/sesi-toko';
				const ids = async (request: never) => {
					const rows = (await (await shifts(request)).json()) as Array<{ id: string }>;
					return rows.map(({ id }) => id).sort();
				};
				assert.deepEqual(
					await ids(event(path)),
					['active', 'today'],
					'locked history keeps active and WITA today'
				);
				assert.deepEqual(await ids(event(path + '?id=old')), []);
				await assert.rejects(async () => shifts(event(path + '?summary=1&id=old')), {
					status: 403
				});
				const active = await shifts(event(path + '?summary=1&id=active'));
				assert.equal(active.status, 200);
				const today = await shifts(event(path + '?summary=1&id=today'));
				assert.equal(today.status, 200);
				assert.deepEqual(await ids(event(path, 'kasir', ['laporan'])), ['active', 'old', 'today']);
			})()
		]);
		const report = {
			stokBahan: { totalItem: 1, totalAsetStok: 2000, bahanKritis: [] },
			marginProduk: [{ nama: 'Teh', omzet: 5000, hpp: 2000, labaKotor: 3000, marginPersen: 60 }]
		};
		const range = {
			requested: {
				start: '2026-09-25',
				end: '2026-09-25',
				startFormatted: '25 Sep',
				endFormatted: '25 Sep',
				type: 'hari'
			},
			dataRequirements: { jenisData: [], prioritas: '', scope: '' }
		};
		assert.doesNotMatch(buildReportContext(report, range, 'kasir'), /Margin 60%|Total Nilai Aset/);
		assert.match(buildReportContext(report, range, 'pemilik'), /Margin 60%/);
		const failures = checks.flatMap((result) =>
			result.status === 'rejected' ? [String(result.reason)] : []
		);
		assert.deepEqual(failures, []);
	} finally {
		await close();
	}
}
