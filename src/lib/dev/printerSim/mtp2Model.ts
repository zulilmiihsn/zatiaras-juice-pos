/**
 * Shared types, specifications, thermal row timing helpers, and bitmap verification
 * for the Virtual MTP-II 58 mm thermal printer simulator.
 */

import { ROM_CELL_HEIGHT, type RomGlyph } from '../../utils/receiptText.js';

export const DOTS_PER_LINE = 384;
export const BYTES_PER_LINE = DOTS_PER_LINE / 8;
export const DOTS_PER_MM = 8;

export interface Mtp2Config {
	/** Paper speed in mm/s. Listings give 50–80. */
	speedMmS: number;
	/** Input buffer in bytes (asumsi). */
	bufferBytes: number;
	/** Default ESC/POS line spacing in dots (asumsi). */
	lineSpacingDots: number;
	/** Distance from the head to the tear bar in mm (asumsi). */
	headToTearMm: number;
	/** Paper left on the roll in mm. */
	paperMm: number;
	/** Battery charge, 0–100. */
	batteryPct: number;
}

export const DEFAULT_MTP2_CONFIG: Mtp2Config = {
	speedMmS: 60,
	bufferBytes: 4096,
	lineSpacingDots: 30,
	headToTearMm: 10,
	paperMm: 12_000,
	batteryPct: 80
};

export const MTP2_ASSUMPTIONS: Array<{ name: string; value: string; basis: string }> = [
	{ name: 'Resolusi', value: '203 dpi, 384 dot/baris', basis: 'listing penjual (konsisten)' },
	{ name: 'Kecepatan', value: '50–80 mm/s', basis: 'listing penjual' },
	{ name: 'Buffer masukan', value: 'bawaan 4 KB', basis: 'asumsi, tidak ada di datasheet' },
	{ name: 'Jarak baris LF', value: '30 dot (3,75 mm)', basis: 'asumsi, umum di printer mini' },
	{ name: 'Kepala ke gigi sobek', value: '10 mm', basis: 'asumsi, ukur unit asli' },
	{
		name: 'Baris padat melambat',
		value: '>96 titik/baris hingga 2× lebih lambat',
		basis: 'asumsi'
	},
	{ name: 'Pudar baterai', value: 'mulai terlihat di bawah ±35%', basis: 'asumsi' },
	{ name: 'Mati baterai', value: '≤3%', basis: 'asumsi' },
	{ name: 'Pemotong kertas', value: 'tidak ada', basis: 'spesifikasi (gigi sobek manual)' }
];

export type Mtp2Status = 'idle' | 'printing' | 'starved' | 'paper-out' | 'overheat' | 'off';

export interface PaperRow {
	/** 48 bytes of burned dots, or null for a fed (blank) row. */
	bits: Uint8Array | null;
	/** 0–1 darkness the head could deliver on this row. */
	darkness: number;
	/** The motor stopped and restarted on this row; real paper shows a faint band here. */
	restart: boolean;
}

export type Mtp2Event =
	| { kind: 'command'; at: number; name: string; detail?: string }
	| { kind: 'warning'; at: number; message: string }
	| { kind: 'error'; at: number; message: string };

export interface Mtp2Job {
	startedAt: number;
	firstRow: number;
	bytesReceived: number;
	bytesDropped: number;
	commands: Map<string, number>;
	events: Mtp2Event[];
	stalls: number;
	resets: number;
	lastByteAt: number;
	lastRowAt: number | null;
	finishedAt: number | null;
}

export type ParseState =
	| { mode: 'command' }
	| { mode: 'raster'; bytesPerRow: number; rowsLeft: number }
	| { mode: 'feed'; dotsLeft: number }
	| { mode: 'text'; rows: Uint8Array[]; next: number; feedAfter: number };

export interface TextStyle {
	bold: boolean;
	scaleX: number;
	scaleY: number;
	align: 'left' | 'center' | 'right';
}

export const RESET_STYLE: TextStyle = { bold: false, scaleX: 1, scaleY: 1, align: 'left' };

/**
 * Stand-in ROM font for Node tests: every character gets its own fixed dot pattern, so a wrong,
 * missing, or shifted character shows up as mismatched rows. The page swaps in romGlyph.
 */
export const patternGlyph: RomGlyph = (code, bold) => {
	const bits = new Uint8Array(ROM_CELL_HEIGHT * 2);
	if (code === 0x20) return bits;
	for (let y = 2; y < ROM_CELL_HEIGHT - 2; y++) {
		let row = ((code * 2654435761 + y * 40503) >>> 20) & 0x7fe0;
		if (bold) row |= row >> 1;
		bits[y * 2] = (row >> 8) & 0xff;
		bits[y * 2 + 1] = row & 0xf0;
	}
	return bits;
};

/** A blank feed moves the motor without heating; a fixed row time keeps it simple. */
export function rowTimeMs(speedMmS: number, darkDots: number): number {
	const base = 1000 / (speedMmS * DOTS_PER_MM);
	// The head heats in strobe groups; dense rows need more strobes (asumsi).
	const slow = darkDots <= 96 ? 1 : 1 + (darkDots - 96) / (DOTS_PER_LINE - 96);
	return base * slow;
}

export function countDots(row: Uint8Array): number {
	let n = 0;
	for (const byte of row) {
		let b = byte;
		while (b) {
			n += b & 1;
			b >>= 1;
		}
	}
	return n;
}

export interface JobVerdict {
	matchedRows: number;
	mismatchedRows: number;
	firstMismatch: number | null;
	/** Receipt-relative rows that differ, capped for display. */
	mismatchRows: number[];
	fadedRows: number;
	restartRows: number;
	/** Rows of the receipt still inside the printer when tearing right after printing. */
	contentBelowTearRows: number;
}

export interface Mtp2VerifiablePrinter {
	readonly rows: readonly PaperRow[];
	readonly config: Pick<Mtp2Config, 'headToTearMm'>;
}

/** Compares what the head burned with the bitmap the app meant to print. */
export function verifyMtp2Job(
	printer: Mtp2VerifiablePrinter,
	job: Mtp2Job,
	expected: { width: number; height: number; bytes: Uint8Array }
): JobVerdict {
	const bytesPerRow = expected.width / 8;
	let matched = 0;
	let mismatched = 0;
	let first: number | null = null;
	const mismatchRows: number[] = [];
	let faded = 0;
	let restart = 0;
	let lastInk = -1;
	for (let r = 0; r < expected.height; r++) {
		const row = printer.rows[job.firstRow + r];
		const want = expected.bytes.subarray(r * bytesPerRow, (r + 1) * bytesPerRow);
		const wantInk = want.some((b) => b !== 0);
		if (wantInk) lastInk = r;
		let ok = !!row;
		if (row) {
			for (let i = 0; i < BYTES_PER_LINE && ok; i++) {
				const want8 = i < want.length ? want[i] : 0;
				if ((row.bits?.[i] ?? 0) !== want8) ok = false;
			}
			if (row.bits && row.darkness < 0.6) faded++;
			if (row.restart) restart++;
		}
		if (ok) matched++;
		else {
			mismatched++;
			first ??= r;
			if (mismatchRows.length < 4000) mismatchRows.push(r);
		}
	}
	const jobEnd = printer.rows.length;
	const lastInkRow = job.firstRow + lastInk;
	const tearRow = jobEnd - printer.config.headToTearMm * DOTS_PER_MM;
	return {
		matchedRows: matched,
		mismatchedRows: mismatched,
		firstMismatch: first,
		mismatchRows,
		fadedRows: faded,
		restartRows: restart,
		contentBelowTearRows: lastInk < 0 ? 0 : Math.max(0, lastInkRow - tearRow + 1)
	};
}
