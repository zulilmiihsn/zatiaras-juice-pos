/**
 * Shared types, defaults, and timing primitives for simulated printer transport links.
 */

import type { VirtualMtp2 } from './mtp2';

type BleProfile = 'ae00' | 'unknown-uuid' | 'spp-only';
type CashierDevice = 'android' | 'pc';

export interface LinkSettings {
	bleProfile: BleProfile;
	/** BLE connection interval in ms (asumsi; Android usually negotiates 7.5–50). */
	bleIntervalMs: number;
	/** Packets the phone gets out per connection event (asumsi; 1 when Android waits per write). */
	blePacketsPerEvent: number;
	/** Classic Bluetooth SPP throughput in bytes/s (asumsi). */
	sppBytesPerSecond: number;
	/** USB bulk throughput in bytes/s (asumsi). */
	usbBytesPerSecond: number;
	device: CashierDevice;
	faults: {
		bleDisconnectAfterBytes: number | null;
		usbDriverLocked: boolean;
		serverDown: boolean;
		rawBtMissing: boolean;
	};
}

export const DEFAULT_LINK_SETTINGS: LinkSettings = {
	bleProfile: 'ae00',
	bleIntervalMs: 15,
	blePacketsPerEvent: 1,
	sppBytesPerSecond: 11_000,
	usbBytesPerSecond: 150_000,
	device: 'android',
	faults: {
		bleDisconnectAfterBytes: null,
		usbDriverLocked: false,
		serverDown: false,
		rawBtMissing: false
	}
};

export type LinkEvent = {
	at: number;
	channel: string;
	message: string;
	level: 'info' | 'warn' | 'error';
};

export interface LinkStats {
	channel: string;
	startedAt: number;
	endedAt: number | null;
	bytes: number;
	writes: number;
	largestWrite: number;
	violations: number;
}

export interface SimHost {
	printer: VirtualMtp2;
	settings: LinkSettings;
	/** Shows the browser's device chooser; resolves to the picked index or null when cancelled. */
	choose(kind: 'bluetooth' | 'usb', names: string[]): Promise<number | null>;
	log(event: Omit<LinkEvent, 'at'>): void;
	stats(stats: LinkStats): void;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const now = () => performance.now();

export function requireGesture(): void {
	const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } })
		.userActivation;
	if (activation && !activation.isActive)
		throw new DOMException(
			'Must be handling a user gesture to show a permission request.',
			'SecurityError'
		);
}

export function newStats(channel: string): LinkStats {
	return {
		channel,
		startedAt: now(),
		endedAt: null,
		bytes: 0,
		writes: 0,
		largestWrite: 0,
		violations: 0
	};
}

/** Serialises packets onto a shared air-time schedule. */
export class Pacer {
	private next = 0;
	constructor(private readonly costMs: () => number) {}
	async slot(packets = 1): Promise<void> {
		const start = Math.max(now(), this.next);
		this.next = start + this.costMs() * packets;
		await sleep(this.next - now());
	}
}

/** Streams bytes over a flow-controlled link at a fixed rate. */
export async function streamBlocking(
	host: SimHost,
	data: Uint8Array,
	bytesPerSecond: number,
	chunk = 512
) {
	for (let offset = 0; offset < data.length; offset += chunk) {
		const part = data.subarray(offset, offset + chunk);
		await sleep((part.length / bytesPerSecond) * 1000);
		await host.printer.receiveBlocking(part, now);
	}
}
