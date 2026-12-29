/**
 * Fake hardware behind the app's real print paths. The app keeps calling navigator.bluetooth,
 * navigator.usb, WebSocket and the intent launcher exactly as in production; only what answers
 * those calls is simulated, with the timing and failure modes of the real links.
 */
import { ungzip } from 'pako';
import { setIntentLauncher } from '$lib/utils/receiptPrint';
import { buildReceiptEscPos } from '$lib/utils/escposBuilder';
import { BYTES_PER_LINE, DOTS_PER_LINE } from './mtp2';
import { fakeBluetooth, fakeUsb } from './transportHardware';
import {
	DEFAULT_LINK_SETTINGS,
	newStats,
	now,
	sleep,
	streamBlocking,
	type LinkEvent,
	type LinkSettings,
	type LinkStats,
	type SimHost
} from './transportTypes';

export { DEFAULT_LINK_SETTINGS, type LinkEvent, type LinkSettings, type LinkStats };

const ANDROID_UA =
	'Mozilla/5.0 (Linux; Android 13; SM-A145F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36';

function decodeRawBt(url: string): Uint8Array {
	const match =
		/^intent:base64,([A-Za-z0-9+/=]+)#Intent;scheme=rawbt;package=ru\.a402d\.rawbtprinter;end;$/.exec(
			url
		);
	if (!match) throw new Error('Amplop intent RawBT tidak sah');
	const binary = atob(match[1]);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/** RawBT (Android) and RawBT Print Server (PC) both forward ESC/POS unchanged over SPP. */
async function rawBtForward(host: SimHost, channel: string, bytes: Uint8Array, connectMs: number) {
	const stats = newStats(channel);
	host.log({ channel, level: 'info', message: `RawBT menerima ${bytes.length} byte ESC/POS` });
	await sleep(connectMs);
	host.log({ channel, level: 'info', message: 'SPP (RFCOMM) terhubung ke MTP-II' });
	await streamBlocking(host, bytes, host.settings.sppBytesPerSecond);
	stats.bytes = bytes.length;
	stats.writes = 1;
	stats.largestWrite = bytes.length;
	stats.endedAt = now();
	host.stats(stats);
	host.log({ channel, level: 'info', message: 'RawBT selesai mengirim' });
}

/** print-intent receives HTML; the helper renders it at printer resolution and sends raster ESC/POS. */
async function printIntentForward(host: SimHost, url: string) {
	const channel = 'print-intent';
	const match = /^intent:\/\/#Intent;scheme=print-intent;S\.content=([A-Za-z0-9+/=]+);end$/.exec(
		url
	);
	if (!match) throw new Error('Amplop print-intent tidak sah');
	const binary = atob(match[1]);
	const gz = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) gz[i] = binary.charCodeAt(i);
	const pages = JSON.parse(ungzip(gz, { toText: true })) as string[];
	const html = pages[0] ?? '';
	const img = /<img src="(data:image\/png;base64,[^"]+)" width="(\d+)" height="(\d+)"/.exec(html);
	const printWidthMm = Number(/html,body\{margin:0;padding:0;width:(\d+)mm/.exec(html)?.[1] ?? 48);
	if (!img) throw new Error('HTML print-intent tidak berisi gambar struk');
	host.log({
		channel,
		level: 'info',
		message: `print-intent menerima HTML ${html.length} karakter, lebar halaman ${printWidthMm} mm`
	});
	const image = new Image();
	image.src = img[1];
	await image.decode();
	// Asumsi: the helper fits the page width onto the printer's 384 dots and thresholds at 50%.
	const scale = DOTS_PER_LINE / Number(img[2]);
	const width = DOTS_PER_LINE;
	const height = Math.round(Number(img[3]) * scale);
	const canvas = document.createElement('canvas');
	canvas.width = width;
	canvas.height = height;
	const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
	ctx.fillStyle = 'white';
	ctx.fillRect(0, 0, width, height);
	ctx.drawImage(image, 0, 0, Number(img[2]) * scale, height);
	const pixels = ctx.getImageData(0, 0, width, height).data;
	const bits = new Uint8Array(BYTES_PER_LINE * height);
	for (let i = 0; i < width * height; i++) if (pixels[i * 4] < 128) bits[i >> 3] |= 0x80 >> (i & 7);
	if (scale !== 1)
		host.log({
			channel,
			level: 'warn',
			message: `Helper menskalakan gambar ${img[2]} px ke ${Math.round(Number(img[2]) * scale)} dot`
		});
	await rawBtForward(host, channel, buildReceiptEscPos({ width, height, bytes: bits }), 1500);
}

function fakeWebSocket(host: SimHost, Original: typeof WebSocket) {
	class PrintServerSocket extends EventTarget {
		static readonly CONNECTING = 0;
		static readonly OPEN = 1;
		static readonly CLOSING = 2;
		static readonly CLOSED = 3;
		readyState = 0;
		bufferedAmount = 0;
		onopen: ((ev: Event) => void) | null = null;
		onclose: ((ev: Event) => void) | null = null;
		onerror: ((ev: Event) => void) | null = null;
		onmessage: ((ev: Event) => void) | null = null;
		constructor(readonly url: string) {
			super();
			setTimeout(() => {
				if (host.settings.faults.serverDown) {
					host.log({
						channel: 'Server',
						level: 'error',
						message: `${url} menolak koneksi (server mati)`
					});
					this.readyState = 3;
					this.onerror?.(new Event('error'));
					this.onclose?.(new Event('close'));
					return;
				}
				this.readyState = 1;
				host.log({ channel: 'Server', level: 'info', message: `WebSocket terbuka: ${url}` });
				this.onopen?.(new Event('open'));
			}, 40);
		}
		send(text: string) {
			if (this.readyState !== 1)
				throw new DOMException('WebSocket is not open', 'InvalidStateError');
			this.bufferedAmount += text.length;
			// Loopback drains at tens of MB/s.
			setTimeout(
				() => {
					this.bufferedAmount = 0;
					let bytes: Uint8Array;
					try {
						bytes = decodeRawBt(text);
					} catch (error) {
						host.log({ channel: 'Server', level: 'error', message: (error as Error).message });
						return;
					}
					setTimeout(() => {
						this.readyState = 3;
						this.onclose?.(new Event('close'));
					}, 30);
					void rawBtForward(host, 'Server', bytes, 300);
				},
				Math.max(1, text.length / 40_000)
			);
		}
		close() {
			this.readyState = 3;
		}
	}
	const isPrintServer = (url: string | URL) =>
		/^ws:\/\/(localhost|127\.0\.0\.1):40213\/?$/.test(String(url));
	const Patched = function (this: unknown, url: string | URL, protocols?: string | string[]) {
		return isPrintServer(url) ? new PrintServerSocket(String(url)) : new Original(url, protocols);
	} as unknown as typeof WebSocket;
	Object.assign(Patched, {
		CONNECTING: 0,
		OPEN: 1,
		CLOSING: 2,
		CLOSED: 3,
		prototype: Original.prototype
	});
	return Patched;
}

/** Installs every fake; the returned function restores the real browser objects. */
export function installPrinterSim(host: SimHost): () => void {
	const nav = navigator as unknown as Record<string, unknown>;
	const OriginalWebSocket = window.WebSocket;
	Object.defineProperty(navigator, 'bluetooth', { value: fakeBluetooth(host), configurable: true });
	Object.defineProperty(navigator, 'usb', { value: fakeUsb(host), configurable: true });
	Object.defineProperty(navigator, 'userAgent', {
		get: () =>
			host.settings.device === 'android' ? ANDROID_UA : Object.getPrototypeOf(navigator).userAgent,
		configurable: true
	});
	window.WebSocket = fakeWebSocket(host, OriginalWebSocket);
	setIntentLauncher((url) => {
		if (host.settings.device !== 'android') {
			host.log({
				channel: 'Intent',
				level: 'error',
				message: 'Browser PC tidak bisa membuka intent Android'
			});
			return;
		}
		if (host.settings.faults.rawBtMissing) {
			host.log({
				channel: 'Intent',
				level: 'error',
				message: 'Aplikasi helper tidak terpasang: Android menampilkan halaman error / Play Store'
			});
			return;
		}
		const task = url.startsWith('intent:base64,')
			? Promise.resolve().then(() => rawBtForward(host, 'RawBT', decodeRawBt(url), 700 + 1200))
			: printIntentForward(host, url);
		task.catch((error: Error) =>
			host.log({ channel: 'Intent', level: 'error', message: error.message })
		);
	});
	return () => {
		setIntentLauncher(null);
		window.WebSocket = OriginalWebSocket;
		delete nav.bluetooth;
		delete nav.usb;
		delete nav.userAgent;
	};
}
