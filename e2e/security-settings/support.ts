import { expect, type Page, type Request } from '@playwright/test';
import { gotoHydrated } from '../helpers';

export async function openPrinterSettings(page: Page) {
	await mockSettingsSession(page);
	await gotoHydrated(page, '/pengaturan/printer', '#nama-toko');
	// The textbox exists in SSR; its loaded value proves the component has actually mounted.
	// The first test after a cold dev server waits for Vite to optimise dependencies, longer than 5 s.
	await expect(page.locator('#nama-toko')).toHaveValue('Zatiaras Juice', { timeout: 20_000 });
}

export async function exercisePrinter(
	page: Page,
	method: 'usb' | 'bluetooth' | 'server',
	paperSize: '58mm' | '80mm',
	failure:
		| ''
		| 'partial'
		| 'stall'
		| 'pre-send'
		| 'post-send'
		| 'flushed-close'
		| 'blocked-storage'
		| 'concurrent' = ''
) {
	await openPrinterSettings(page);
	return page.evaluate(
		async ({ method, paperSize, failure }) => {
			const enginePath = '/src/lib/services/printerEngine.ts';
			const printPath = '/src/lib/utils/receiptPrint.ts';
			const rasterPath = '/src/lib/utils/receiptRaster.ts';
			const escposPath = '/src/lib/utils/escposBuilder.ts';
			const engine = (await import(
				enginePath
			)) as typeof import('../../src/lib/services/printerEngine');
			const print = (await import(printPath)) as typeof import('../../src/lib/utils/receiptPrint');
			const raster = (await import(
				rasterPath
			)) as typeof import('../../src/lib/utils/receiptRaster');
			const escpos = (await import(
				escposPath
			)) as typeof import('../../src/lib/utils/escposBuilder');
			const data = print.buildSampleReceipt(
				print.DEFAULT_RECEIPT_SETTINGS,
				new Date('2026-10-20T04:00:00.000Z')
			);
			data.customerName = 'Rina <script>alert(1)</script> ' + 'Pelanggan '.repeat(8);
			data.address = 'Alamat cabang dengan nama jalan dan keterangan sangat panjang '.repeat(4);
			data.items[0].name = 'Jus Mangga Jumbo dengan nama produk sangat panjang '.repeat(3);
			data.items[0].details = 'Catatan panjang '.repeat(12) + '\nCafe\u0301 \u6d4b\u8bd5';
			const expected = await raster.renderReceipt(data, paperSize);
			const chunks: Uint8Array[] = [];
			const messages: string[] = [];
			const socketUrls: string[] = [];
			let httpRequests = 0;
			let closed = false;
			let requests = 0;
			const originalFetch = window.fetch.bind(window);
			window.fetch = async (input, init) => {
				if (String(input).includes(':40213/')) {
					httpRequests++;
					messages.push(String(init?.body));
					return new Response('', { status: 200 });
				}
				return originalFetch(input, init);
			};
			const usbDevice = {
				opened: true,
				configuration: {
					interfaces: [
						{
							interfaceNumber: 0,
							alternates: [{ endpoints: [{ direction: 'out', endpointNumber: 1 }] }]
						}
					]
				},
				async open() {
					requests++;
				},
				async selectConfiguration() {
					requests++;
				},
				async claimInterface() {
					requests++;
				},
				async close() {
					closed = true;
				},
				async transferOut(_endpoint: number, bytes: Uint8Array) {
					if (failure === 'stall') return { status: 'stall', bytesWritten: 0 };
					const written = failure === 'partial' ? Math.min(31, bytes.length) : bytes.length;
					chunks.push(bytes.slice(0, written));
					return { status: 'ok', bytesWritten: written };
				}
			};
			Object.defineProperty(navigator, 'usb', {
				configurable: true,
				value: {
					async requestDevice() {
						requests++;
						return usbDevice;
					}
				}
			});
			const characteristic = {
				properties: { write: true },
				async writeValueWithResponse(bytes: Uint8Array) {
					chunks.push(bytes.slice());
				}
			};
			const gatt = {
				connected: true,
				async connect() {
					requests++;
					return gatt;
				},
				disconnect() {
					closed = true;
				},
				async getPrimaryService() {
					return {
						async getCharacteristics() {
							return [characteristic];
						}
					};
				}
			};
			Object.defineProperty(navigator, 'bluetooth', {
				configurable: true,
				value: {
					async requestDevice() {
						requests++;
						return { name: 'Printer Uji', gatt };
					}
				}
			});
			class PrinterSocket {
				onopen: (() => void) | null = null;
				onerror: (() => void) | null = null;
				onclose: (() => void) | null = null;
				bufferedAmount = 0;
				constructor(url: string) {
					socketUrls.push(url);
					queueMicrotask(() => (failure === 'pre-send' ? this.onerror?.() : this.onopen?.()));
				}
				send(message: string) {
					messages.push(message);
					if (failure === 'post-send') {
						this.bufferedAmount = 10;
						queueMicrotask(() => this.onerror?.());
					}
					if (failure === 'flushed-close') {
						// The server accepted the job, drained the buffer, then closed the socket.
						this.bufferedAmount = 10;
						queueMicrotask(() => {
							this.bufferedAmount = 0;
							this.onclose?.();
						});
					}
				}
				close() {
					this.onclose = null;
				}
			}
			Object.defineProperty(window, 'WebSocket', { configurable: true, value: PrinterSocket });
			engine.savePrinterConfig({ method, paperSize });
			if (failure === 'blocked-storage') {
				const original = Storage.prototype.setItem;
				Storage.prototype.setItem = function (this: Storage, key: string, value: string) {
					if (key === 'pos_printer_config')
						throw new DOMException('Blocked fixture', 'QuotaExceededError');
					return original.call(this, key, value);
				};
			}
			let error = '';
			let concurrentError = '';
			try {
				const first = engine.printReceiptUnified({ receiptData: data });
				if (failure === 'concurrent') {
					try {
						await engine.printReceiptUnified({ receiptData: data });
					} catch (caught) {
						concurrentError = String(caught);
					}
				}
				await first;
			} catch (caught) {
				error = String(caught);
			}
			const bytes = Uint8Array.from(chunks.flatMap((chunk) => [...chunk]));
			const expectedBytes = escpos.buildReceiptEscPos(expected.bitmap);
			let serverBytes = new Uint8Array();
			if (method === 'server' && messages[0]) {
				const prefix = 'intent:base64,';
				const suffix = '#Intent;scheme=rawbt;package=ru.a402d.rawbtprinter;end;';
				if (!messages[0].startsWith(prefix) || !messages[0].endsWith(suffix))
					throw new Error('Invalid vendor RawBT envelope');
				serverBytes = Uint8Array.from(
					atob(messages[0].slice(prefix.length, -suffix.length)),
					(char) => char.charCodeAt(0)
				);
			}
			const image = new Image();
			image.src = expected.imageUrl;
			await image.decode();
			const canvas = document.createElement('canvas');
			canvas.width = image.width;
			canvas.height = image.height;
			const ctx = canvas.getContext('2d')!;
			ctx.drawImage(image, 0, 0);
			const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
			let pixelParity = true;
			for (let p = 0; p < canvas.width * canvas.height; p++) {
				const bit = !!(expected.bitmap.bytes[p >> 3] & (0x80 >> (p & 7)));
				if (pixels[p * 4] !== (bit ? 0 : 255) || pixels[p * 4 + 3] !== 255) pixelParity = false;
			}
			const overflow = expected.layout.nodes.filter((node) => {
				if (node.type !== 'text') return false;
				ctx.font =
					(node.bold ? 'bold ' : '') +
					node.size +
					'px Arial, Roboto, "Helvetica Neue", "Liberation Sans", sans-serif';
				const width = ctx.measureText(node.text).width;
				const left =
					node.x - (node.align === 'right' ? width : node.align === 'center' ? width / 2 : 0);
				return (
					left < 11.9 || left + width > canvas.width - 11.9 || node.y + node.size > canvas.height
				);
			}).length;
			const orderLabel = expected.layout.nodes.find(
				(node) => node.type === 'text' && node.text === 'NOMOR PESANAN'
			);
			const orderNumber = expected.layout.nodes.find(
				(node) => node.type === 'text' && node.text === '007'
			);
			return {
				error,
				orderNumberProminent:
					orderLabel?.type === 'text' &&
					orderNumber?.type === 'text' &&
					orderNumber.bold &&
					orderNumber.size >= 40 &&
					orderNumber.size > orderLabel.size &&
					orderNumber.align === 'center' &&
					orderNumber.x === canvas.width / 2,
				concurrentError,
				closed,
				requests,
				httpRequests,
				sockets: socketUrls.length,
				messages: messages.length,
				wireParity:
					method === 'server'
						? serverBytes.length === expectedBytes.length &&
							serverBytes.every((byte, i) => byte === expectedBytes[i])
						: bytes.length === expectedBytes.length &&
							bytes.every((byte, i) => byte === expectedBytes[i]),
				maxChunk: Math.max(0, ...chunks.map((chunk) => chunk.length)),
				pixelParity,
				overflow,
				width: canvas.width,
				logoInk: expected.bitmap.bytes
					.slice((12 * canvas.width) / 8, (108 * canvas.width) / 8)
					.some((byte) => byte !== 0),
				paperMatches:
					method !== 'server' ||
					serverBytes[
						serverBytes.findIndex(
							(byte, i) =>
								byte === 0x1d &&
								serverBytes[i + 1] === 0x76 &&
								serverBytes[i + 2] === 0x30 &&
								serverBytes[i + 3] === 0
						) + 4
					] === (paperSize === '80mm' ? 72 : 48),
				unsafeHtml: messages.some((message) => message.includes('<script>'))
			};
		},
		{ method, paperSize, failure }
	);
}

// Halaman Pengaturan Pemilik > Keamanan setelah dipecah ke store +
// kartu. Mock jaringan; tidak ada kredensial atau PIN nyata yang diubah.
export async function mockSettingsSession(
	page: Page,
	role: 'pemilik' | 'kasir' = 'pemilik',
	clock: 'fixed' | 'manual' = 'fixed'
) {
	const writes: Array<{ method: string; url: string; body: unknown }> = [];
	if (clock === 'fixed') await page.clock.setFixedTime(new Date('2026-10-20T04:00:00.000Z'));
	const expiresAt = Date.parse('2026-10-20T05:00:00.000Z');
	await page.addInitScript(
		({ role, expiresAt }) => {
			localStorage.setItem('selectedBranch', 'samarinda');
			localStorage.setItem(
				'zatiaras_session',
				JSON.stringify({
					isAuthenticated: true,
					user: { id: 'u', username: 'pengaturanuji', role, branch: 'samarinda' },
					expiresAt
				})
			);
		},
		{ role, expiresAt }
	);
	await page.route('**/api/**', async (route) => {
		const request: Request = route.request();
		const url = new URL(request.url());
		const path = url.pathname;
		if (request.method() !== 'GET') {
			writes.push({ method: request.method(), url: request.url(), body: request.postDataJSON() });
			await route.fulfill({ json: { ok: true } });
			return;
		}
		if (path === '/api/pos/kiosk') {
			await route.fulfill({ status: 401, json: { message: 'Sesi kasir diperlukan.' } });
			return;
		}
		const data =
			path === '/api/session'
				? {
						success: true,
						authenticated: true,
						user: { id: 'u', username: 'pengaturanuji', role, branch: 'samarinda' },
						expiresAt
					}
				: path === '/api/csrf'
					? { success: true, token: 'test-token' }
					: path === '/api/pengaturan'
						? [{ id: 'cfg-1', pinConfigured: true, halaman_terkunci: ['catat'] }]
						: (path === '/api/buku-kas' ||
									path === '/api/transaksi-kasir' ||
									path === '/api/pos/history') &&
							  url.searchParams.get('pagination') === 'cursor'
							? { data: [], nextCursor: null, hasMore: false }
							: [];
		await route.fulfill({ json: data });
	});
	return writes;
}

export function expectOnlyNotificationRegistration(
	writes: Awaited<ReturnType<typeof mockSettingsSession>>
) {
	// Layout mendaftarkan perangkat notifikasi saat mount; navigasi tidak boleh memutasi pengaturan.
	for (const write of writes) {
		expect(new URL(write.url).pathname).toBe('/api/antrean/notifikasi/perangkat');
		expect(write.method).toBe('POST');
	}
}
