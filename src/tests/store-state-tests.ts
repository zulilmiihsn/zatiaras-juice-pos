import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, realpathSync, rmSync, existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type ViteDevServer } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { calculateCartTotal, isCustomCartItem } from '../lib/utils/cartPricing.js';
import { getCartItemKey, normalizeStoredCartItems } from '../lib/utils/cartKey.js';
import { checkRecipeEditor } from './helpers/storeStateMenuChecks';

interface HarnessProps {
	emptyCart?: boolean;
	customerName?: string;
	paymentMethod?: string;
	quantity?: number;
	portion?: 'reguler' | 'jumbo';
	jumboPrice?: number | null;
	catatMode?: 'pemasukan' | 'pengeluaran';
	repeatMode?: boolean;
}

const root = realpathSync.native(process.cwd());
const cacheParent = realpathSync.native(tmpdir());
const cacheDir = mkdtempSync(join(cacheParent, 'zatiaras-store-tests-'));
let server: ViteDevServer | undefined;
let dispose: (() => void) | undefined;
try {
	server = await createServer({
		root,
		configFile: false,
		cacheDir,
		logLevel: 'error',
		plugins: [
			{
				name: 'store-test-kit-boundaries',
				resolveId(id) {
					if (id === 'state-test-render') return '\0state-test-render';
					if (id === '$app/environment' || id === '$app/navigation') return `\0store-test:${id}`;
				},
				load(id) {
					if (id === '\0state-test-render') {
						// Renderer dan komponen harus memakai instance runtime Svelte yang sama.
						return `import {render} from 'svelte/server';
import Harness from '/src/tests/StoreStateHarness.svelte';
import {smartCache} from '$lib/utils/cache';
import {createPosCart, matchesStoredCart, posCart} from '$lib/stores/posCart.svelte';
import {setBrowser} from '$app/environment';
import {readPendingKioskPayment} from '$lib/services/kioskPosPayment';
export function run(props) { return render(Harness, {props}).body; }
export function dispose() { smartCache.destroy(); }
export {createPosCart, matchesStoredCart, posCart, readPendingKioskPayment, setBrowser};`;
					}
					if (id === '\0store-test:$app/environment')
						return 'export let browser=false; export const dev=false, building=false; export function setBrowser(v){ browser=v; }';
					if (id === '\0store-test:$app/navigation')
						return 'export function goto() { throw new Error("Unexpected navigation in state contract"); }';
				}
			},
			svelte({ configFile: false })
		],
		resolve: { alias: { $lib: join(root, 'src/lib') }, dedupe: ['svelte'] },
		server: { middlewareMode: true, hmr: false, watch: null },
		optimizeDeps: { noDiscovery: true, include: [] },
		appType: 'custom'
	});
	const harness = (await server.ssrLoadModule('state-test-render')) as {
		run: (props: HarnessProps) => string;
		dispose: () => void;
		readPendingKioskPayment: (scope: { branch: string; userId: string }) => unknown;
		createPosCart: (scopedKey?: string) => {
			items: unknown[];
			revision: string | null;
			totalItems: number;
			totalHarga: number;
			matchesCurrentPrices: (
				index: number,
				product: Record<string, unknown>,
				addOns: unknown[]
			) => boolean;
			addItem: (
				product: Record<string, unknown>,
				addOns: unknown[],
				porsi: 'reguler' | 'jumbo',
				sugar: string,
				ice: string,
				quantity: number,
				note: string
			) => boolean;
			clearCart: () => void;
		};
		matchesStoredCart: (scopedKey: string, items: unknown[], revision: string | null) => boolean;
		posCart: {
			items: unknown[];
			totalItems: number;
			totalHarga: number;
			reloadFromStorage: () => void;
			clearCart: () => void;
		};
		setBrowser: (value: boolean) => void;
	};
	dispose = harness.dispose;

	const { createMenuState } = (await server.ssrLoadModule(
		'/src/lib/stores/menuState.svelte.ts'
	)) as typeof import('../lib/stores/menuState.svelte');
	const { selectedBranch } = (await server.ssrLoadModule(
		'/src/lib/stores/selectedBranch.svelte.ts'
	)) as typeof import('../lib/stores/selectedBranch.svelte');
	await checkRecipeEditor({ createMenuState, selectedBranch });
	function state(props: HarnessProps = {}): Record<string, string> {
		const html = harness.run(props);
		assert.match(html, /<output\s/);
		return Object.fromEntries(
			[...html.matchAll(/data-([a-z-]+)="([^"]*)"/g)].map((m) => [m[1], m[2]])
		);
	}

	// Test POS Cart Calculation Logic (Bayar State Domain Logic)
	await test('actual payment store and cart utility agree on portion, add-ons, and quantity', () => {
		const cases: ReadonlyArray<readonly [HarnessProps, number]> = [
			[{}, 24_000],
			[{ quantity: 3, portion: 'jumbo', jumboPrice: 15_000 }, 51_000],
			[{ portion: 'jumbo', jumboPrice: 0 }, 4_000],
			[{ portion: 'jumbo', jumboPrice: null }, 24_000]
		];
		for (const [props, expected] of cases) {
			const actual = state(props);
			assert.equal(Number(actual.total), expected); // (10000 + 2000) * 2 = 24000
			const calculated = calculateCartTotal([
				{
					product: { harga: 10_000, harga_jumbo: props.jumboPrice ?? null },
					jumlah: props.quantity ?? 2,
					porsi: props.portion ?? 'reguler',
					addOns: [{ harga: 2_000 }]
				}
			]);
			assert.equal(calculated.total, expected);
			assert.equal(calculated.items, props.quantity ?? 2);
			assert.equal(Number(actual.qty), calculated.items);
		}
		const emptyActual = state({ emptyCart: true });
		assert.equal(Number(emptyActual.total), 0);
		assert.equal(Number(emptyActual.qty), 0);
	});

	await test('legacy cart drafts without jumlah default to one while corrupt quantities are rejected', () => {
		assert.deepEqual(calculateCartTotal([{ product: { harga: 10_000 } }]), {
			items: 1,
			total: 10_000
		});
		assert.deepEqual(calculateCartTotal([{ product: { harga: 10_000 }, jumlah: Number.NaN }]), {
			items: 0,
			total: 0
		});

		const legacyNormalized = normalizeStoredCartItems([
			{
				product: {
					id: 'p-1',
					nama: 'Es Teh',
					harga: 10_000,
					price_token: 'tok-legacy'
				}
			}
		]);
		assert.equal(legacyNormalized.length, 1);
		assert.equal(legacyNormalized[0].jumlah, 1);
		assert.equal(legacyNormalized[0].product.price_token, 'tok-legacy');
		assert.deepEqual(calculateCartTotal(legacyNormalized), { items: 1, total: 10_000 });

		const envelopeNormalized = normalizeStoredCartItems({
			schema_version: 2,
			branch: 'samarinda',
			items: [
				{ product: { id: 'p-ok', nama: 'Jus Mangga', harga: 12_000 } },
				{ product: { id: 'p-zero', nama: 'Nol', harga: 10_000 }, jumlah: 0 },
				{ product: { id: 'p-neg', nama: 'Negatif', harga: 10_000 }, jumlah: -2 },
				{ product: { id: 'p-float', nama: 'Pecahan', harga: 10_000 }, jumlah: 1.5 },
				{ product: { id: 'p-str', nama: 'Teks', harga: 10_000 }, jumlah: 'dua' },
				{ product: { id: 'p-bad-price', nama: 'Harga Rusak', harga: -100 }, jumlah: 1 },
				{ product: { id: 'p-num-name', nama: 123, harga: 10_000 }, jumlah: 1 },
				{ jumlah: 1 }
			]
		});
		assert.equal(envelopeNormalized.length, 1);
		assert.equal(envelopeNormalized[0].product.id, 'p-ok');
		assert.equal(envelopeNormalized[0].jumlah, 1);
		assert.deepEqual(calculateCartTotal(envelopeNormalized), { items: 1, total: 12_000 });

		const minimalKioskNormalized = normalizeStoredCartItems([
			{ product: { id: 'juice', harga: 10_000 }, jumlah: 1, addOns: [] }
		]);
		assert.equal(minimalKioskNormalized.length, 1);
		assert.equal(minimalKioskNormalized[0].product.id, 'juice');
		assert.equal(minimalKioskNormalized[0].product.nama, '');
		assert.deepEqual(calculateCartTotal(minimalKioskNormalized), { items: 1, total: 10_000 });
	});

	await test('getCartItemKey produces canonical keys across add-on order, default porsi, and note casing', () => {
		const baseProduct = {
			id: 'p-1',
			nama: 'Jus Mangga',
			harga: 10_000,
			tipe: 'minuman' as const
		};
		const keyA = getCartItemKey({
			product: baseProduct,
			addOns: [
				{ id: 'b', nama: 'Boba', harga: 2_000 },
				{ id: 'a', nama: 'Jelly', harga: 2_000 }
			],
			gula: 'normal',
			es: 'sedikit',
			catatan: '  Tanpa   Sedotan '
		});
		const keyB = getCartItemKey({
			product: baseProduct,
			porsi: 'reguler',
			addOns: [
				{ id: 'a', nama: 'Jelly', harga: 2_000 },
				{ id: 'b', nama: 'Boba', harga: 2_000 }
			],
			gula: 'normal',
			es: 'sedikit',
			catatan: 'tanpa sedotan'
		});
		assert.equal(keyA, keyB);
	});

	await test('corrupt pending kiosk payment is set aside instead of blocking checkout', () => {
		const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
		const scope = { branch: 'samarinda', userId: 'u-1' };
		const key = 'pos_kiosk_pending:' + JSON.stringify([scope.branch, scope.userId]);
		const backing = new Map([[key, '{"id":"sale-1",']]);
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			writable: true,
			value: {
				getItem: (k: string) => backing.get(k) ?? null,
				setItem: (k: string, v: string) => void backing.set(k, v),
				removeItem: (k: string) => void backing.delete(k)
			}
		});
		try {
			assert.equal(harness.readPendingKioskPayment(scope), null);
			assert.deepEqual([...backing], [[key + ':rusak', '{"id":"sale-1",']]);
			backing.set(key, '{"id":"sale-2"}');
			assert.deepEqual(harness.readPendingKioskPayment(scope), { id: 'sale-2' });
			assert.equal(backing.has(key), true);
		} finally {
			if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
			else Reflect.deleteProperty(globalThis, 'localStorage');
		}
	});

	await test('legacy pos_cart migration retains original draft across reloads when storage is full, and removes legacy key only after write succeeds', () => {
		const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
		const backing = new Map<string, string>([
			['selectedBranch', 'samarinda'],
			[
				'pos_cart',
				JSON.stringify([
					{ product: { id: 'p-1', nama: 'Es Teh', harga: 10_000 } },
					{ product: { id: 'p-2', nama: 'Jus Jeruk', harga: 12_000 }, jumlah: 2 }
				])
			]
		]);
		let failWrites = true;
		const mockStorage = {
			getItem: (k: string) => backing.get(k) ?? null,
			setItem: (k: string, v: string) => {
				if (failWrites) throw new Error('QuotaExceededError');
				backing.set(k, v);
			},
			removeItem: (k: string) => {
				backing.delete(k);
			}
		};
		Object.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			writable: true,
			value: mockStorage
		});
		harness.setBrowser(true);
		try {
			// Percobaan pertama saat storage HP penuh: keranjang tetap terbuka dan key lama tetap utuh.
			harness.posCart.reloadFromStorage();
			assert.equal(harness.posCart.items.length, 2);
			assert.equal(harness.posCart.totalItems, 3);
			assert.equal(harness.posCart.totalHarga, 34_000);
			assert.notEqual(mockStorage.getItem('pos_cart'), null);
			assert.equal(mockStorage.getItem('pos_cart_samarinda'), null);

			// Reload ulang saat storage masih penuh: draf asli tetap utuh dan dapat dibuka kembali.
			harness.posCart.reloadFromStorage();
			assert.equal(harness.posCart.totalItems, 3);
			assert.equal(harness.posCart.totalHarga, 34_000);
			assert.notEqual(mockStorage.getItem('pos_cart'), null);

			// Setelah storage longgar: salinan cabang tersimpan, baru key warisan dihapus.
			failWrites = false;
			harness.posCart.reloadFromStorage();
			assert.equal(harness.posCart.totalItems, 3);
			assert.equal(harness.posCart.totalHarga, 34_000);
			assert.equal(mockStorage.getItem('pos_cart'), null);
			assert.notEqual(mockStorage.getItem('pos_cart_samarinda'), null);

			// Scoped kiosk cart matchesStoredCart tetap cocok setelah addItem walau urutan properti / default tipe dinormalisasi.
			const scopedKey = 'pos_cart_kiosk_samarinda_u1_s1';
			assert.equal(isCustomCartItem({ product: { id: 'custom-legacy' } }), true);
			assert.equal(isCustomCartItem({ product: { id: 'p-kiosk' } }), false);
			const scoped = harness.createPosCart(scopedKey);
			assert.equal(
				scoped.addItem(
					{ id: 'p-no-jumbo', nama: 'Jus', harga: 10_000, harga_jumbo: null },
					[],
					'jumbo',
					'',
					'',
					1,
					''
				),
				false
			);
			assert.equal(scoped.totalItems, 0);
			scoped.addItem({ id: 'p-kiosk', nama: 'Jus', harga: 10_000 }, [], 'reguler', '', '', 1, '');
			assert.equal(
				scoped.addItem({ id: 'p-kiosk', nama: 'Jus', harga: 15_000 }, [], 'reguler', '', '', 1, ''),
				false
			);
			assert.equal(scoped.totalItems, 1);
			assert.equal(scoped.totalHarga, 10_000);
			assert.equal(
				scoped.matchesCurrentPrices(0, { id: 'p-kiosk', nama: 'Jus', harga: 15_000 }, []),
				false
			);
			assert.equal(
				scoped.matchesCurrentPrices(0, { id: 'p-kiosk', nama: 'Jus', harga: 10_000 }, []),
				true
			);
			const addonProduct = { id: 'p-addon', nama: 'Jus tambahan', harga: 10_000 };
			assert.equal(
				scoped.addItem(
					addonProduct,
					[{ id: 'a1', nama: 'Madu', harga: 1_000 }],
					'reguler',
					'',
					'',
					1,
					''
				),
				true
			);
			assert.equal(
				scoped.addItem(
					addonProduct,
					[{ id: 'a1', nama: 'Madu', harga: 2_000 }],
					'reguler',
					'',
					'',
					1,
					''
				),
				false
			);
			assert.equal(scoped.totalItems, 2);
			assert.equal(scoped.totalHarga, 21_000);
			const jumbo = { id: 'p-jumbo', nama: 'Jus jumbo', harga: 10_000, harga_jumbo: 10_000 };
			assert.equal(scoped.addItem(jumbo, [], 'jumbo', '', '', 1, ''), true);
			assert.equal(scoped.matchesCurrentPrices(2, { ...jumbo, harga_jumbo: null }, []), false);
			assert.equal(
				scoped.addItem({ ...jumbo, harga_jumbo: null }, [], 'jumbo', '', '', 1, ''),
				false
			);
			assert.equal(
				scoped.matchesCurrentPrices(1, addonProduct, [{ id: 'a1', nama: 'Madu', harga: 2_000 }]),
				false
			);
			assert.equal(harness.matchesStoredCart(scopedKey, scoped.items, scoped.revision), true);
			assert.equal(harness.matchesStoredCart(scopedKey, scoped.items, 'wrong-revision'), false);
			// Item kios minimal tanpa product.nama juga dipertahankan dan cocok dengan revisi tersimpan.
			scoped.items = [{ product: { id: 'juice', harga: 10_000 }, jumlah: 1, addOns: [] }];
			const reloaded = harness.createPosCart(scopedKey);
			assert.equal(reloaded.items.length, 1);
			assert.equal(harness.matchesStoredCart(scopedKey, reloaded.items, reloaded.revision), true);
			scoped.clearCart();
		} finally {
			failWrites = false;
			harness.posCart.clearCart();
			harness.setBrowser(false);
			if (originalStorage) {
				Object.defineProperty(globalThis, 'localStorage', originalStorage);
			} else {
				Reflect.deleteProperty(globalThis, 'localStorage');
			}
		}
	});

	await test('actual canPay rejects empty cart, missing customer, and missing payment', () => {
		assert.equal(state()['online-can-pay'], 'true');
		for (const props of [{ emptyCart: true }, { customerName: '  ' }, { paymentMethod: '' }]) {
			assert.equal(state(props)['online-can-pay'], 'false');
		}
	});

	await test('offline transition preserves QRIS and cash with checkout prerequisites', () => {
		for (const paymentMethod of ['qris', 'tunai']) {
			const actual = state({ paymentMethod });
			assert.equal(actual['offline-method'], paymentMethod);
			assert.equal(actual['offline-can-pay'], 'true');
		}
		assert.equal(state({ paymentMethod: 'transfer' })['offline-method'], 'tunai');
		assert.equal(state({ emptyCart: true })['offline-can-pay'], 'false');
		assert.equal(state({ customerName: '' })['offline-can-pay'], 'false');
	});

	// Test Catat State Mode Switching
	await test('actual Catat transitions reset the form and choose the canonical category', () => {
		for (const [catatMode, expectedCategory] of [
			['pengeluaran', 'beban_usaha'],
			['pemasukan', 'pendapatan_usaha']
		] as const) {
			const actual = state({ catatMode });
			assert.equal(actual.mode, catatMode);
			assert.equal(actual.category, expectedCategory);
			// Reset nama when switching mode
			assert.equal(actual.name, '');
		}
	});
	await test('reselecting the active Catat mode retains entered text', () => {
		for (const catatMode of ['pemasukan', 'pengeluaran'] as const) {
			assert.equal(state({ catatMode, repeatMode: true }).name, 'Catatan dipertahankan');
		}
	});

	// Test Cash Calculation & Exact Amount (Uang Pas)
	await test('actual exact-cash action matches the total and yields zero change', () => {
		for (const props of [{}, { emptyCart: true }, { quantity: 3 }]) {
			const actual = state(props);
			assert.equal(Number(actual.cash), Number(actual.total));
			assert.equal(Number(actual.change), 0);
		}
	});
} finally {
	try {
		dispose?.();
		await server?.close();
	} finally {
		const target = realpathSync.native(cacheDir);
		assert.equal(dirname(target), cacheParent, 'Unexpected store-test cache cleanup parent');
		assert.match(
			basename(target),
			/^zatiaras-store-tests-/,
			'Unexpected store-test cache cleanup directory'
		);
		rmSync(target, { recursive: true, force: true });
		assert.equal(existsSync(target), false);
	}
}

console.log('store-state-tests: actual Svelte stores and production cart policy passed');
