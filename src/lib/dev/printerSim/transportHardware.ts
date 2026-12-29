/**
 * Simulated Web Bluetooth (BLE) and WebUSB hardware transports for Virtual MTP-II.
 */

import {
	newStats,
	now,
	Pacer,
	requireGesture,
	sleep,
	streamBlocking,
	type SimHost
} from './transportTypes';

const MTP2_SERVICE = '0000ae00-0000-1000-8000-00805f9b34fb';
const UNKNOWN_SERVICE = '0000ff00-0000-1000-8000-00805f9b34fb';
const BLE_PAYLOAD = 20;

export function fakeBluetooth(host: SimHost) {
	let connected = false;
	let sent = 0;
	let stats = newStats('BLE');
	const pacer = new Pacer(() => host.settings.bleIntervalMs / host.settings.blePacketsPerEvent);
	const listeners = new Set<() => void>();

	function drop(reason: string) {
		if (!connected) return;
		connected = false;
		host.log({ channel: 'BLE', level: 'error', message: reason });
		for (const listener of listeners) listener();
	}

	const characteristic = {
		uuid: '0000ae01-0000-1000-8000-00805f9b34fb',
		properties: { write: true, writeWithoutResponse: true },
		async writeValueWithoutResponse(value: BufferSource) {
			await write(value, 1);
		},
		async writeValueWithResponse(value: BufferSource) {
			// Request plus acknowledgement each need a connection event.
			await write(value, 2);
		},
		async writeValue(value: BufferSource) {
			await write(value, 2);
		}
	};

	async function write(value: BufferSource, events: number) {
		if (!connected)
			throw new DOMException(
				'GATT Server is disconnected. Cannot perform GATT operations.',
				'NetworkError'
			);
		const bytes =
			value instanceof Uint8Array
				? value
				: ArrayBuffer.isView(value)
					? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
					: new Uint8Array(value);
		if (stats.endedAt === null || now() - stats.endedAt > 2000) {
			stats = newStats('BLE');
			host.log({
				channel: 'BLE',
				level: 'info',
				message: 'Mulai kirim lewat karakteristik 0xAE01'
			});
		}
		stats.writes++;
		stats.largestWrite = Math.max(stats.largestWrite, bytes.length);
		if (bytes.length > BLE_PAYLOAD) {
			stats.violations++;
			host.stats(stats);
			host.log({
				channel: 'BLE',
				level: 'error',
				message: `Tulis ${bytes.length} byte melebihi muatan ATT ${BLE_PAYLOAD} byte (MTU 23)`
			});
			throw new DOMException('GATT operation failed for unknown reason.', 'NetworkError');
		}
		await pacer.slot(events);
		if (!connected)
			throw new DOMException(
				'GATT Server is disconnected. Cannot perform GATT operations.',
				'NetworkError'
			);
		const limit = host.settings.faults.bleDisconnectAfterBytes;
		if (limit !== null && sent + bytes.length > limit) {
			drop(`Koneksi BLE putus setelah ${sent} byte (simulasi gangguan)`);
			throw new DOMException(
				'GATT Server is disconnected. Cannot perform GATT operations.',
				'NetworkError'
			);
		}
		sent += bytes.length;
		stats.bytes += bytes.length;
		stats.endedAt = now();
		host.printer.receiveDropping(bytes.slice(), now());
		host.stats(stats);
	}

	const service = (uuid: string) => ({
		uuid,
		async getCharacteristics() {
			await sleep(60);
			return [
				characteristic,
				{ uuid: '0000ae02-0000-1000-8000-00805f9b34fb', properties: { notify: true } }
			];
		}
	});

	let allowed: string[] = [];
	const exposedService = () =>
		host.settings.bleProfile === 'unknown-uuid' ? UNKNOWN_SERVICE : MTP2_SERVICE;
	const server = {
		get connected() {
			return connected;
		},
		async connect() {
			await sleep(700);
			connected = true;
			sent = 0;
			stats = newStats('BLE');
			host.log({ channel: 'BLE', level: 'info', message: 'GATT terhubung ke MTP-II' });
			return server;
		},
		disconnect() {
			if (connected) host.log({ channel: 'BLE', level: 'info', message: 'GATT diputus oleh app' });
			connected = false;
		},
		async getPrimaryService(uuid: string) {
			await sleep(80);
			if (!allowed.includes(uuid))
				throw new DOMException(
					`Origin is not allowed to access the service ${uuid}.`,
					'SecurityError'
				);
			if (uuid !== exposedService())
				throw new DOMException(
					`No Services matching UUID ${uuid} found in Device.`,
					'NotFoundError'
				);
			return service(uuid);
		},
		async getPrimaryServices() {
			await sleep(80);
			// Chrome only lists services named in optionalServices.
			return allowed.includes(exposedService()) ? [service(exposedService())] : [];
		}
	};

	const device = {
		id: 'sim-mtp2',
		name: 'MTP-II',
		gatt: server,
		addEventListener(type: string, listener: () => void) {
			if (type === 'gattserverdisconnected') listeners.add(listener);
		}
	};

	return {
		async requestDevice(options: { optionalServices?: string[] }) {
			requireGesture();
			allowed = (options.optionalServices ?? []).map((s) => s.toLowerCase());
			// Classic-only (SPP) printers never show up in the Web Bluetooth chooser.
			const names = host.settings.bleProfile === 'spp-only' ? [] : ['MTP-II'];
			const picked = await host.choose('bluetooth', names);
			if (picked === null)
				throw new DOMException('User cancelled the requestDevice() chooser.', 'NotFoundError');
			return device;
		},
		async getAvailability() {
			return true;
		}
	};
}

export function fakeUsb(host: SimHost) {
	let stats = newStats('USB');
	const device = {
		productName: 'MTP-II',
		manufacturerName: 'GOOJPRT',
		opened: false,
		configuration: null as null | { interfaces: unknown[] },
		async open() {
			await sleep(120);
			device.opened = true;
		},
		async close() {
			await sleep(40);
			device.opened = false;
		},
		async selectConfiguration() {
			device.configuration = {
				interfaces: [
					{
						interfaceNumber: 0,
						alternates: [
							{
								alternateSetting: 0,
								endpoints: [
									{ endpointNumber: 2, direction: 'in' },
									{ endpointNumber: 1, direction: 'out' }
								]
							}
						]
					}
				]
			};
		},
		async claimInterface() {
			await sleep(30);
			if (host.settings.faults.usbDriverLocked)
				throw new DOMException('Unable to claim interface.', 'NetworkError');
		},
		async selectAlternateInterface() {},
		async transferOut(endpoint: number, data: BufferSource) {
			if (!device.opened)
				throw new DOMException('The device must be opened first.', 'InvalidStateError');
			if (endpoint !== 1)
				throw new DOMException(
					'The specified endpoint is not part of a claimed interface.',
					'NotFoundError'
				);
			const bytes = new Uint8Array(
				ArrayBuffer.isView(data)
					? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
					: data
			);
			if (stats.endedAt === null || now() - stats.endedAt > 2000) stats = newStats('USB');
			stats.writes++;
			stats.largestWrite = Math.max(stats.largestWrite, bytes.length);
			// Bulk OUT is NAKed while the printer buffer is full, so the transfer just takes longer.
			await streamBlocking(host, bytes, host.settings.usbBytesPerSecond, 64);
			stats.bytes += bytes.length;
			stats.endedAt = now();
			host.stats(stats);
			return { status: 'ok', bytesWritten: bytes.length };
		}
	};
	return {
		async requestDevice() {
			requireGesture();
			const picked = await host.choose('usb', ['GOOJPRT MTP-II']);
			if (picked === null) throw new DOMException('No device selected.', 'NotFoundError');
			return device;
		},
		async getDevices() {
			return [];
		}
	};
}
