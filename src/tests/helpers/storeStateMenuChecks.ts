import assert from 'node:assert/strict';
import test from 'node:test';

export async function checkRecipeEditor({
	createMenuState,
	selectedBranch
}: {
	createMenuState: typeof import('../../lib/stores/menuState.svelte').createMenuState;
	selectedBranch: typeof import('../../lib/stores/selectedBranch.svelte').selectedBranch;
}) {
	await test('editor resep mengabaikan respons lama dan memblokir simpan saat gagal atau tertunda', async (t) => {
		const replies: Array<(r: Response) => void> = [];
		let sequence = 4;
		const writes: Array<{
			produk: { id: string };
			resep: Array<{ bahan_id: string }>;
			expected_recipe_version: string;
		}> = [];
		t.mock.method(globalThis, 'fetch', (input: string, init?: RequestInit) => {
			if (input === '/api/csrf') return Response.json({ token: 'csrf-test' });
			if (input === '/api/produk/save-atomic') {
				writes.push(JSON.parse(String(init?.body)));
				return Response.json({ ok: true, pending_sync: true, sequence, recipe_version: 'new' });
			}
			if (input.includes('produk_id='))
				return new Promise<Response>((resolve) => replies.push(resolve));
			return Response.json([]);
		});
		const menu = createMenuState({
			showNotif: () => {},
			afterUpdate: async () => {},
			fetchRecipes: async () => {}
		});
		const open = (id: string) =>
			menu.openMenuForm({
				id,
				nama: id,
				harga: 17000,
				tipe: 'minuman',
				ekstra_ids: [],
				is_active: true,
				lacak_bahan: true
			});
		const reply = (index: number, id: string, version: string) =>
			replies[index](
				Response.json([
					{
						id: version,
						produk_id: id,
						cabang_id: 'samarinda',
						bahan_id: version,
						porsi: 'reguler',
						jumlah_per_item: 1
					}
				])
			);
		const first = open('A');
		menu.closeMenuForm();
		const second = open('B');
		reply(1, 'B', 'b');
		await second;
		reply(0, 'A', 'a');
		await first;
		assert.equal(menu.recipeItems[0].bahan_id, 'b');
		const again = open('A');
		assert.equal(menu.recipeItems.length, 0);
		menu.closeMenuForm();
		const last = open('A');
		reply(3, 'A', 'fresh');
		await last;
		reply(2, 'A', 'old');
		await again;
		assert.equal(menu.recipeItems[0].bahan_id, 'fresh');
		const closed = open('B');
		menu.closeMenuForm();
		reply(4, 'B', 'ignored');
		await closed;
		assert.equal(menu.recipeItems.length, 0);
		const failed = open('A');
		await menu.saveMenu();
		replies[5](Response.json({ message: 'offline' }, { status: 503 }));
		await failed;
		menu.setTrackIngredients(false);
		await menu.saveMenu();
		assert.equal(writes.length, 0);
		const changed = open('B');
		selectedBranch.value = 'berau';
		selectedBranch.value = 'samarinda';
		reply(6, 'B', 'stale');
		await changed;
		assert.equal(menu.recipeItems.length, 0);
		const valid = open('B');
		reply(7, 'B', 'current');
		await valid;
		await menu.saveMenu();
		assert.equal(writes[0].produk.id, 'B');
		assert.equal(writes[0].resep[0].bahan_id, 'current');
		assert.equal(writes[0].expected_recipe_version, 'current');
		assert.equal(menu.showMenuForm, true);
		assert.match(menu.menuSaveBlock, /sinkron/i);
		await menu.saveMenu();
		assert.equal(writes.length, 1);
		const oldRead = menu.confirmRecipeSync();
		reply(8, 'B', 'current');
		await oldRead;
		assert.equal(menu.showMenuForm, true);
		const newRead = menu.confirmRecipeSync();
		reply(9, 'B', 'new');
		await newRead;
		assert.equal(menu.showMenuForm, false);
		assert.equal(writes.length, 1);
		sequence = 0;
		const invalid = open('B');
		reply(10, 'B', 'current');
		await invalid;
		await menu.saveMenu();
		assert.match(menu.menuSaveBlock, /belum terkonfirmasi/);
		assert.equal(menu.recipePending, false);
		await menu.saveMenu();
		assert.equal(writes.length, 2);
	});
}
