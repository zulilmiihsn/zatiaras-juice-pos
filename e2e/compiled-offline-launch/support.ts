import { expect, type BrowserContext, type Page } from '@playwright/test';

// Keep the real navigation sequence intact; only print browser diagnostics on failure.
export async function observePosNavigation(page: Page, scenario = 'reconnect') {
	const session = await page.context().newCDPSession(page);
	const lifecycle: object[] = [];
	const assets = new Map<
		string,
		{ path: string; frame?: string; loader: string; at: number; initiator: string }
	>();
	const responses = new Map<string, object>();
	let staticCacheHits = 0;
	const pathOf = (url: string) => new URL(url).pathname;

	session.on('Page.frameNavigated', ({ frame }) => {
		if (!frame.parentId)
			lifecycle.push({
				event: 'commit',
				path: pathOf(frame.url),
				frame: frame.id,
				loader: frame.loaderId
			});
	});
	session.on('Page.frameDetached', ({ frameId, reason }) => {
		lifecycle.push({ event: 'detach', frame: frameId, reason });
	});
	session.on(
		'Network.requestWillBeSent',
		({ requestId, request, type, frameId, loaderId, timestamp, initiator }) => {
			const path = pathOf(request.url);
			const info = { path, frame: frameId, loader: loaderId, at: timestamp };
			if (type === 'Document') lifecycle.push({ event: 'document', requestId, ...info });
			else if (path.startsWith('/_app/immutable/'))
				assets.set(requestId, { ...info, initiator: initiator.type });
		}
	);
	session.on('Network.responseReceived', ({ requestId, response, type, timestamp }) => {
		const info = {
			status: response.status,
			serviceWorker: response.fromServiceWorker,
			workerSource: response.serviceWorkerResponseSource,
			routerSource: response.serviceWorkerRouterInfo?.actualSourceType,
			diskCache: response.fromDiskCache,
			at: timestamp
		};
		if (type === 'Document') lifecycle.push({ event: 'document-response', requestId, ...info });
		else if (assets.has(requestId)) {
			responses.set(requestId, info);
			if (info.routerSource === 'cache') staticCacheHits++;
			if (response.status >= 400)
				lifecycle.push({
					event: 'asset-http',
					requestId,
					...assets.get(requestId),
					response: info
				});
		}
	});
	session.on(
		'Network.loadingFailed',
		({ requestId, type, canceled, errorText, blockedReason, timestamp }) => {
			const asset = assets.get(requestId);
			if (type === 'Document' || asset) {
				lifecycle.push({
					event: type === 'Document' ? 'document-failure' : 'asset-failure',
					requestId,
					...asset,
					response: responses.get(requestId) ?? null,
					canceled,
					errorText,
					blockedReason,
					failedAt: timestamp
				});
			}
		}
	);
	await session.send('Page.enable');
	await session.send('Network.enable');

	return {
		get staticCacheHits() {
			return staticCacheHits;
		},
		logFailure: () => {
			const report = { scenario, requested: assets.size, responded: responses.size, lifecycle };
			console.error('POS_RECONNECT ' + JSON.stringify(report));
			// Publish bounded synthetic diagnostics without requiring access to the test artifact.
			if (process.env.GITHUB_ACTIONS === 'true') {
				const lines = lifecycle.slice(0, 35).map((event) => JSON.stringify(event));
				const summary = [`Module requests: ${assets.size}; responses: ${responses.size}`, ...lines]
					.join('\n')
					.replaceAll('%', '%25')
					.replaceAll('\n', '%0A');
				console.error(`::warning title=POS reconnect diagnostics::${summary}`);
			}
		},
		detach: () => session.detach().catch(() => undefined)
	};
}

/** Mocks login and kiosk endpoints; the returned state is mutated by the test to steer them. */
export async function installOfflineKiosk(context: BrowserContext, username: string) {
	const kiosk = {
		attempts: [] as string[],
		saved: new Set<string>(),
		disconnected: false,
		getStatus: 200,
		price: 10_000,
		jumbo: null as number | null,
		category: null as { id: string; nama: string } | null,
		hasAddon: false,
		branch: 'samarinda'
	};
	const { attempts, saved } = kiosk;
	let cashierId: string | undefined;
	await context.route('**/api/veriflogin', async (route) => {
		const response = await route.fetch();
		const login = await response.json();
		expect(response.ok()).toBe(true);
		cashierId = login.user.id;
		await route.fulfill({ response, json: { ...login, cashierPos: true } });
	});
	await context.route('**/api/pos/kiosk', async (route) => {
		// A fulfilled test route otherwise responds even when Chromium is offline.
		if (kiosk.disconnected) return route.abort('internetdisconnected');
		const request = route.request();
		if (request.method() === 'GET') {
			if (kiosk.getStatus !== 200) return route.fulfill({ status: kiosk.getStatus });
			expect(cashierId).toBeTruthy();
			const expiresAt = Date.now() + 3600000;
			return route.fulfill({
				json: {
					scope: 'operasional',
					branch: kiosk.branch,
					userId: cashierId,
					username,
					pairedWebSession: true,
					expiresAt,
					catalogExpiresAt: expiresAt,
					pinRequired: false,
					shiftStatus: { state: 'open', id: 'offline-cash-shift', openingCash: 0 },
					products: [
						{
							id: 'juice',
							nama: 'Jus Offline Uji',
							harga: kiosk.price,
							hargaJumbo: kiosk.jumbo,
							tipe: 'minuman',
							gambar: null,
							deskripsi: null,
							category: kiosk.category,
							addOns: kiosk.hasAddon ? [{ id: 'honey', nama: 'Madu', harga: 1000 }] : []
						},
						{
							id: 'water',
							nama: 'Air Putih Uji',
							harga: 5000,
							hargaJumbo: null,
							tipe: 'minuman',
							gambar: null,
							deskripsi: null,
							category: null,
							addOns: [{ id: 'honey', nama: 'Madu', harga: 1000 }]
						}
					]
				}
			});
		}
		const { expectedBranch, expectedUserId, sale, prepared } = request.postDataJSON();
		expect(expectedBranch).toBe('samarinda');
		expect(expectedUserId).toBe(cashierId);
		expect(sale.shiftId).toBe('offline-cash-shift');
		expect(prepared === true).toBe(sale.customerName === 'Uji Pembayaran Tunai');
		expect(sale).not.toHaveProperty('prepared');
		attempts.push(sale.id);
		if (sale.customerName === 'Uji Perlu Diperiksa')
			return route.fulfill({ status: 409, json: { message: 'Shift aktif sudah berubah.' } });
		if (!saved.has(sale.id)) {
			saved.add(sale.id);
			return route.abort('failed');
		}
		return route.fulfill({
			json: {
				receiptId: sale.id,
				orderNumber: 5,
				receipt: {
					items: [
						{
							product_id: 'juice',
							nama: 'Jus Offline Uji',
							porsi: 'reguler',
							jumlah: 1,
							harga: 10000,
							nominal: 10000,
							harga_dasar: 10000,
							total_tambahan: 0,
							tambahan: []
						}
					],
					total_amount: 10000,
					total_qty: 1,
					customer_name: sale.customerName,
					cash_received: 12000,
					change: 2000,
					metode_bayar: 'tunai',
					committed_at: '2026-12-01T01:00:00.000Z'
				}
			}
		});
	});
	return kiosk;
}
