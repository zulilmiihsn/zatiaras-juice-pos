import { expect, test, type Locator } from '@playwright/test';
import { loginAsOwner } from '../helpers';

const CART_PANEL = 'aside[aria-label="Panel Pesanan Kasir"]';
const WARMUP_ROUNDS = 2;
const MEASURED_ROUNDS = 10;

// Measure from the native click to the first frame callback after the cart count changes.
// The callback precedes paint, so the result is a rendering proxy rather than INP.
async function measureCartClick(action: Locator, expectedCount: number): Promise<number> {
	const probe = await action.evaluateHandle(
		(button, { cartSelector, expectedCount }) => {
			const cart = document.querySelector(cartSelector);
			if (!cart) throw new Error('Panel Pesanan Kasir tidak ditemukan.');
			const count = () => Number(cart.querySelector('h2 + span')?.textContent?.trim() ?? 0);
			if (count() === expectedCount) throw new Error('Jumlah keranjang sudah sama sebelum klik.');

			let clickTime = 0;
			let frame = 0;
			let resolve!: (milliseconds: number | null) => void;
			const done = new Promise<number | null>((settle) => {
				resolve = settle;
			});
			const observer = new MutationObserver(() => {
				if (count() !== expectedCount) return;
				observer.disconnect();
				frame = requestAnimationFrame(() => stop(performance.now() - clickTime));
			});
			const onClick = (event: MouseEvent) => {
				if (!event.isTrusted || !event.composedPath().includes(button)) return;
				document.removeEventListener('click', onClick, true);
				clickTime = event.timeStamp;
				observer.observe(cart, { childList: true, subtree: true, characterData: true });
			};
			function stop(milliseconds: number | null = null) {
				document.removeEventListener('click', onClick, true);
				observer.disconnect();
				cancelAnimationFrame(frame);
				clearTimeout(timer);
				resolve(milliseconds);
			}
			const timer = setTimeout(stop, 10_000);
			document.addEventListener('click', onClick, true);
			return { done, stop };
		},
		{ cartSelector: CART_PANEL, expectedCount }
	);
	try {
		await action.click({ timeout: 5_000 });
		const latency = await probe.evaluate(({ done }) => done);
		if (latency === null || !Number.isFinite(latency) || latency < 0) {
			throw new Error(`Gagal mengukur perubahan jumlah keranjang menjadi ${expectedCount}.`);
		}
		return latency;
	} finally {
		try {
			await probe.evaluate(({ stop }) => stop());
		} finally {
			await probe.dispose();
		}
	}
}

function latencySummary(values: number[]) {
	const sorted = [...values].sort((a, b) => a - b);
	const percentile = (fraction: number) =>
		Number(sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(2));
	return { samples: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}

test('ukur respons dan heap keranjang kasir pada fixture lokal', async ({
	page,
	context,
	browser
}, testInfo) => {
	await loginAsOwner(page);
	await page.goto('/pos');
	const product = page.getByRole('button', { name: /(?:Pilih|Tambah) Es Teh UAT/ });
	await expect(product).toBeVisible({ timeout: 60_000 });
	const cart = page.locator(CART_PANEL);
	const emptyCart = cart.getByText('Keranjang Masih Kosong', { exact: true });
	await expect(emptyCart).toBeVisible();
	const actions = [
		{
			name: 'add',
			button: page.getByRole('button', { name: 'Tambah Rp 10.000', exact: true }),
			count: 1
		},
		{
			name: 'increment',
			button: cart.getByRole('button', { name: 'Tambah jumlah item', exact: true }),
			count: 2
		},
		{
			name: 'clear',
			button: cart.getByRole('button', { name: 'Kosongkan seluruh keranjang', exact: true }),
			count: 0
		}
	] as const;

	const cdp = await context.newCDPSession(page);
	try {
		const heapUsedBytes = async () => (await cdp.send('Runtime.getHeapUsage')).usedSize;
		const samples: Array<{
			round: number;
			action: (typeof actions)[number]['name'];
			clickToUpdatedFrameMs: number;
			heapUsedBytes: number;
		}> = [];
		async function cartRound(round: number) {
			await product.click();
			for (const action of actions) {
				const clickToUpdatedFrameMs = await measureCartClick(action.button, action.count);
				if (round > 0) {
					samples.push({
						round,
						action: action.name,
						clickToUpdatedFrameMs,
						heapUsedBytes: await heapUsedBytes()
					});
				}
			}
			await expect(emptyCart).toBeVisible();
		}

		for (let round = 0; round < WARMUP_ROUNDS; round++) await cartRound(0);
		await cdp.send('HeapProfiler.collectGarbage');
		const startAfterGcBytes = await heapUsedBytes();
		for (let round = 1; round <= MEASURED_ROUNDS; round++) await cartRound(round);
		const endBytes = await heapUsedBytes();
		await cdp.send('HeapProfiler.collectGarbage');
		const endAfterGcBytes = await heapUsedBytes();
		expect(samples).toHaveLength(MEASURED_ROUNDS * actions.length);

		const summary = (action?: (typeof actions)[number]['name']) =>
			latencySummary(
				samples
					.filter((sample) => action === undefined || sample.action === action)
					.map((sample) => sample.clickToUpdatedFrameMs)
			);
		const clickToUpdatedFrame = {
			all: summary(),
			add: summary('add'),
			increment: summary('increment'),
			clear: summary('clear')
		};
		const heap = {
			startAfterGcBytes,
			peakSampledBytes: Math.max(
				startAfterGcBytes,
				endBytes,
				...samples.map((sample) => sample.heapUsedBytes)
			),
			endBytes,
			endAfterGcBytes,
			changeAfterGcBytes: endAfterGcBytes - startAfterGcBytes
		};
		const report = {
			fixture: 'local D1 (Vite dev), Samarinda, Es Teh UAT',
			browser: `${browser.browserType().name()} ${browser.version()}`,
			viewport: page.viewportSize(),
			warmupRounds: WARMUP_ROUNDS,
			measuredRounds: MEASURED_ROUNDS,
			clickToUpdatedFrame,
			heap,
			samples
		};
		console.table(clickToUpdatedFrame);
		console.table(heap);
		await testInfo.attach('cashier-performance.json', {
			body: JSON.stringify(report, null, 2),
			contentType: 'application/json'
		});
	} finally {
		await cdp.detach();
	}
});
