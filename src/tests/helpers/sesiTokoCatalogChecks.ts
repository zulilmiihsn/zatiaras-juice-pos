import { createCatalogFixture } from './kioskCatalog';
import { getResepListForBranch } from '../../lib/server/services/resepService';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { projectKioskEvent } from '../../lib/server/kiosk/kioskD1Projection';
import {
	deleteProdukForBranch,
	getProdukListForBranch,
	insertProdukRowsForBranch,
	updateProdukForBranch
} from '../../lib/server/services/catalogService';
import {
	saveProductAtomicForBranch,
	type SaveAtomicBody
} from '../../lib/server/services/productAtomicService';
import { parseKioskCatalogCommand } from '../../lib/server/kiosk/kioskCatalogParse';
import { projectKioskCatalog } from '../../lib/server/kiosk/kioskCatalogProjection';
import type { checkKioskProjection } from './sesiTokoProjectionChecks';
import { db, session, openedIds, activeCount, expectStatus } from './sesiTokoFixture';

export async function checkKioskCatalogAndClose({
	coordinatedId,
	branch,
	platform,
	openedAt,
	shift,
	opening,
	productId,
	recipeProductId
}: Pick<
	Awaited<ReturnType<typeof checkKioskProjection>>,
	| 'coordinatedId'
	| 'branch'
	| 'platform'
	| 'openedAt'
	| 'shift'
	| 'opening'
	| 'productId'
	| 'recipeProductId'
>) {
	// 0057: direct insert, tracked-flag insert with permit, and delete with permit stay fenced.
	const catalogProductId = `cat-${randomUUID().slice(0, 8)}`;
	await assert.rejects(
		() =>
			db
				.prepare(
					'INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES (?,?,?,?,0,0,0,1)'
				)
				.bind(catalogProductId, branch, 'Direct Blocked', 15000)
				.run(),
		/KIOS_INVENTORY_FENCED/
	);
	await assert.rejects(
		() =>
			db.batch([
				db
					.prepare('INSERT INTO kiosk_inventory_projection_permit(cabang_id) VALUES (?)')
					.bind(branch),
				db
					.prepare(
						'INSERT INTO produk(id,cabang_id,nama,harga,stok,lacak_stok,lacak_bahan,is_active) VALUES (?,?,?,?,0,1,0,1)'
					)
					.bind(catalogProductId, branch, 'Tracked Insert Blocked', 15000),
				db.prepare('DELETE FROM kiosk_inventory_projection_permit WHERE cabang_id=?').bind(branch)
			]),
		/KIOS_INVENTORY_FENCED/
	);
	await assert.rejects(
		() =>
			db.batch([
				db
					.prepare('INSERT INTO kiosk_inventory_projection_permit(cabang_id) VALUES (?)')
					.bind(branch),
				db.prepare('DELETE FROM produk WHERE cabang_id=? AND id=?').bind(branch, productId),
				db.prepare('DELETE FROM kiosk_inventory_projection_permit WHERE cabang_id=?').bind(branch)
			]),
		/KIOS_INVENTORY_FENCED/
	);
	const catalogInsertEvent = {
		sequence: 20,
		kind: 'catalog-updated',
		record: {
			sequence: 20,
			command: {
				action: 'insert',
				rows: [
					{
						id: catalogProductId,
						nama: 'Jus Alpukat',
						harga: 22000,
						harga_jumbo: 27000,
						gambar: null,
						kategori_id: null,
						tipe: 'minuman',
						deskripsi: null,
						ekstra_ids: [],
						is_active: 1,
						created_at: '2026-12-01T00:00:00.000Z',
						updated_at: '2026-12-01T00:00:00.000Z'
					}
				]
			}
		}
	} as const;
	await projectKioskEvent(platform, branch, catalogInsertEvent);
	await projectKioskEvent(platform, branch, catalogInsertEvent); // idempotent replay
	assert.deepEqual(
		{
			...(await db
				.prepare(
					'SELECT nama, harga, harga_jumbo, is_active FROM produk WHERE cabang_id=? AND id=?'
				)
				.bind(branch, catalogProductId)
				.first())
		},
		{ nama: 'Jus Alpukat', harga: 22000, harga_jumbo: 27000, is_active: 1 }
	);
	await projectKioskEvent(platform, branch, {
		sequence: 21,
		kind: 'catalog-updated',
		record: {
			sequence: 21,
			command: {
				action: 'update',
				target: { id: catalogProductId },
				fields: { harga: 24000, updated_at: '2026-12-01T01:00:00.000Z' }
			}
		}
	});
	await projectKioskEvent(platform, branch, {
		sequence: 22,
		kind: 'catalog-updated',
		record: {
			sequence: 22,
			command: {
				action: 'deactivate',
				id: catalogProductId,
				updated_at: '2026-12-01T02:00:00.000Z'
			}
		}
	});
	assert.deepEqual(
		{
			...(await db
				.prepare('SELECT harga, is_active, tipe FROM produk WHERE cabang_id=? AND id=?')
				.bind(branch, catalogProductId)
				.first())
		},
		{ harga: 24000, is_active: 0, tipe: 'dihapus' }
	);
	assert.equal(
		(await getProdukListForBranch(platform, branch, 500)).some((p) => p.id === catalogProductId),
		false,
		'menu terhapus tidak kembali sebagai menu habis di daftar pemilik'
	);
	assert.equal(
		await db
			.prepare('SELECT cabang_id FROM kiosk_inventory_projection_permit WHERE cabang_id=?')
			.bind(branch)
			.first(),
		null
	);
	const {
		platform: catalogCoordinatedPlatform,
		commands: forwardedCatalogCommands,
		project
	} = createCatalogFixture(db, branch);
	await insertProdukRowsForBranch(catalogCoordinatedPlatform, branch, session, [
		{ id: 'svc-prod-1', nama: 'Jus Mangga', harga: 20000 }
	]);
	await updateProdukForBranch(
		catalogCoordinatedPlatform,
		branch,
		session,
		{ id: 'svc-prod-1' },
		{ harga: 21000 }
	);
	await deleteProdukForBranch(catalogCoordinatedPlatform, branch, session, 'svc-prod-1');
	assert.deepEqual(
		forwardedCatalogCommands.map((c) => c.action),
		['insert', 'update', 'deactivate']
	);
	// Formulir menu ikut lewat koordinator; pelacakan stok tetap terkunci dan resep disimpan bersama data produk.
	const saveForm = (
		produk: Record<string, unknown>,
		resep: SaveAtomicBody['resep'] = [],
		version = 'resep-lama'
	) =>
		saveProductAtomicForBranch(catalogCoordinatedPlatform, branch, session, {
			produk: { nama: 'Jus Formulir', harga: 17000, ...produk },
			expected_recipe_version: produk.id === recipeProductId ? version : undefined,
			resep
		});
	forwardedCatalogCommands.length = 0;
	await saveForm({ id: productId, lacak_stok: true });
	await saveForm({});
	assert.deepEqual(
		forwardedCatalogCommands.map((c) => c.action),
		['update', 'insert']
	);
	const sentFields = forwardedCatalogCommands[0].fields as Record<string, unknown>;
	assert.equal(sentFields.nama, 'Jus Formulir');
	assert.equal('is_active' in sentFields, false, 'status habis tidak ikut ditimpa');
	await expectStatus(() => saveForm({ id: productId, lacak_stok: false }), 409);
	assert.equal(forwardedCatalogCommands.length, 2);
	// Resep selalu dikirim bersama perubahan menu dalam satu perintah (replace-all). Pembandingan dengan D1 tidak dipakai
	// karena D1 bisa tertinggal dari outbox koordinator.
	const recipeRow = (jumlah: number) => ({
		bahan_id: 'resep-bahan',
		porsi: 'reguler',
		jumlah_per_item: jumlah,
		jumlah_dasar_per_item: jumlah
	});
	const recipeProduk = { id: recipeProductId, lacak_bahan: true, lacak_stok: false };
	forwardedCatalogCommands.length = 0;
	const delayedRecipe = await saveForm(recipeProduk, [recipeRow(10)]);
	assert.equal('pending_sync' in delayedRecipe && delayedRecipe.pending_sync, true);
	assert.equal('sequence' in delayedRecipe && delayedRecipe.sequence, 1);
	assert.equal(
		'recipe_version' in delayedRecipe && delayedRecipe.recipe_version,
		delayedRecipe.data.recipes[0].id
	);
	const readRecipe = () =>
		getResepListForBranch(catalogCoordinatedPlatform, branch, recipeProductId, 101);
	await expectStatus(readRecipe, 409);
	await expectStatus(() => saveForm(recipeProduk, [recipeRow(12)]), 409);
	await project();
	const [synced] = await readRecipe();
	assert.equal(synced.id, delayedRecipe.data.recipes[0].id);
	const savedRecipe = await saveForm(recipeProduk, [recipeRow(12)], synced.id);
	assert.equal('sequence' in savedRecipe && savedRecipe.sequence, 2);
	assert.equal('pending_sync' in savedRecipe && savedRecipe.pending_sync, false);
	assert.deepEqual(
		forwardedCatalogCommands.map((c) => c.action),
		['recipe', 'recipe', 'recipe']
	);
	const recipeCommand = forwardedCatalogCommands[2];
	assert.equal(recipeCommand.expected_recipe_version, synced.id);
	assert.equal((recipeCommand.fields as { harga: number }).harga, 17000);
	assert.equal(recipeCommand.produk_id, recipeProductId);
	assert.equal((recipeCommand.rows as Array<{ jumlah_per_item: number }>)[0].jumlah_per_item, 12);
	await assert.rejects(
		() =>
			db
				.prepare(
					"UPDATE resep_produk SET jumlah_per_item=99 WHERE cabang_id='berau' AND produk_id=?"
				)
				.bind(recipeProductId)
				.run(),
		/KIOS_INVENTORY_FENCED/,
		'tulis langsung ke resep tetap ditolak'
	);
	// Proyeksi koordinator menggantikan seluruh resep menu dalam satu batch permit.
	const command = parseKioskCatalogCommand(recipeCommand, new Date().toISOString());
	assert.ok(command.action === 'recipe');
	await projectKioskCatalog(db, branch, { sequence: 99, command });
	assert.equal(
		await db
			.prepare('SELECT harga FROM produk WHERE cabang_id=? AND id=?')
			.bind(branch, recipeProductId)
			.first('harga'),
		17000
	);
	const projectedRecipes = await db
		.prepare('SELECT id, jumlah_per_item FROM resep_produk WHERE cabang_id=? AND produk_id=?')
		.bind('berau', recipeProductId)
		.all<{ id: string; jumlah_per_item: number }>();
	assert.deepEqual(
		projectedRecipes.results.map((r) => ({ id: r.id, jumlah_per_item: r.jumlah_per_item })),
		[{ id: command.rows[0].id, jumlah_per_item: 12 }]
	);
	await expectStatus(() => saveForm(recipeProduk, [recipeRow(10)]), 409);
	assert.equal(forwardedCatalogCommands.length, 3);
	const closing = {
		sequence: 3,
		kind: 'shift-closed',
		record: { ...shift, closedAt: openedAt + 5000 }
	} as const;
	await projectKioskEvent(platform, branch, closing);
	await projectKioskEvent(platform, branch, closing);
	await projectKioskEvent(platform, branch, opening);
	assert.equal(await activeCount('berau'), 0, 'late open replay cannot reopen a closed shift');
	await db.prepare('DELETE FROM kiosk_shift_cutover WHERE cabang_id=?').bind('berau').run();
	openedIds.push(coordinatedId);
}
