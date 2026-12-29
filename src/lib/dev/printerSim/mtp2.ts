/**
 * Virtual MTP-II: a 58 mm, 203 dpi direct-thermal printer fed by a byte stream.
 *
 * The model keeps the physical order of a real unit: bytes land in a finite input buffer,
 * the firmware parses ESC/POS only as far as the bytes allow, and the head burns one dot row
 * at a time at paper speed. Every number that is not in a published datasheet is marked
 * "asumsi" in MTP2_ASSUMPTIONS so the page never presents a guess as a measurement.
 */

import type { RomGlyph } from '../../utils/receiptText.js';
import {
	BYTES_PER_LINE,
	countDots,
	DEFAULT_MTP2_CONFIG,
	DOTS_PER_LINE,
	DOTS_PER_MM,
	MTP2_ASSUMPTIONS,
	patternGlyph,
	RESET_STYLE,
	rowTimeMs,
	verifyMtp2Job,
	type JobVerdict,
	type Mtp2Config,
	type Mtp2Event,
	type Mtp2Job,
	type Mtp2Status,
	type PaperRow,
	type ParseState
} from './mtp2Model.js';
import { parseMtp2Command, type Mtp2ParserHost } from './mtp2Parser.js';

export {
	BYTES_PER_LINE,
	DOTS_PER_LINE,
	DOTS_PER_MM,
	MTP2_ASSUMPTIONS,
	patternGlyph,
	type JobVerdict,
	type Mtp2Job
};

export class VirtualMtp2 {
	config: Mtp2Config;
	readonly rows: PaperRow[] = [];
	/** Index of the first row still attached to the roll (rows before it were torn off). */
	tornAt = 0;
	status: Mtp2Status = 'idle';
	headTempC = 25;
	job: Mtp2Job | null = null;
	readonly jobs: Mtp2Job[] = [];

	private buffer: Uint8Array;
	private head = 0;
	private count = 0;
	private parse: ParseState = { mode: 'command' };
	private budgetMs = 0;
	private stalledSince: number | null = null;
	private waiters: Array<() => void> = [];
	private listeners = new Set<() => void>();
	/** Font ROM: pola tetap di Node, perkiraan font browser di halaman simulator. */
	glyph: RomGlyph = patternGlyph;
	private readonly parserHost: Mtp2ParserHost;

	constructor(config: Partial<Mtp2Config> = {}) {
		this.config = { ...DEFAULT_MTP2_CONFIG, ...config };

		this.buffer = new Uint8Array(this.config.bufferBytes);
		this.parserHost = {
			count: () => this.count,
			defaultLineSpacingDots: () => this.config.lineSpacingDots,
			glyph: (...args) => this.glyph(...args),
			style: { ...RESET_STYLE },
			lineSpacingDots: this.config.lineSpacingDots,
			lineChars: [],
			lineAlign: 'left',
			peek: (i) => this.peek(i),
			consume: (n) => this.consume(n),
			take: (n) => this.take(n),
			command: (name, now, detail) => this.command(name, now, detail),
			log: (event) => this.log(event),
			setParse: (state) => {
				this.parse = state;
			}
		};
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private emit(): void {
		for (const listener of this.listeners) listener();
	}

	get bufferUsed(): number {
		return this.count;
	}

	get bufferFree(): number {
		return this.buffer.length - this.count;
	}

	reconfigure(config: Partial<Mtp2Config>): void {
		const next = { ...this.config, ...config };
		if (next.bufferBytes !== this.buffer.length) {
			const data = this.drainAll();
			this.buffer = new Uint8Array(next.bufferBytes);
			this.head = this.count = 0;
			this.write(data.subarray(0, next.bufferBytes));
		}
		this.config = next;
		if (this.status === 'off' && next.batteryPct > 3) this.status = 'idle';
		if (this.status === 'paper-out' && next.paperMm > 0) this.status = 'idle';
		this.emit();
	}

	private drainAll(): Uint8Array {
		const out = new Uint8Array(this.count);
		for (let i = 0; i < this.count; i++) out[i] = this.buffer[(this.head + i) % this.buffer.length];
		return out;
	}

	private write(data: Uint8Array): void {
		const size = this.buffer.length;
		for (const byte of data) {
			this.buffer[(this.head + this.count) % size] = byte;
			this.count++;
		}
	}

	private beginJob(now: number): Mtp2Job {
		if (this.job && this.job.finishedAt === null) return this.job;
		const job: Mtp2Job = {
			startedAt: now,
			firstRow: this.rows.length,
			bytesReceived: 0,
			bytesDropped: 0,
			commands: new Map(),
			events: [],
			stalls: 0,
			resets: 0,
			lastByteAt: now,
			lastRowAt: null,
			finishedAt: null
		};
		this.job = job;
		this.jobs.push(job);
		return job;
	}

	private log(event: Mtp2Event): void {
		this.job?.events.push(event);
	}

	/**
	 * Link without flow control (BLE write-without-response): whatever does not fit is lost,
	 * exactly like a UART FIFO behind a BLE module.
	 */
	receiveDropping(data: Uint8Array, now: number): number {
		if (this.status === 'off') return 0;
		const job = this.beginJob(now);
		job.bytesReceived += data.length;
		job.lastByteAt = now;
		const accepted = Math.min(this.bufferFree, data.length);
		this.write(data.subarray(0, accepted));
		if (accepted < data.length) {
			job.bytesDropped += data.length - accepted;
			this.log({
				kind: 'error',
				at: now,
				message: `Buffer penuh: ${data.length - accepted} byte hilang pada byte ke-${job.bytesReceived - data.length + accepted}`
			});
		}
		this.emit();
		return accepted;
	}

	/** Link with flow control (USB bulk NAK, RFCOMM credits): the sender waits for space. */
	async receiveBlocking(data: Uint8Array, clock: () => number): Promise<void> {
		let offset = 0;
		while (offset < data.length) {
			if (this.status === 'off') throw new Error('Printer mati.');
			if (this.bufferFree === 0) {
				await new Promise<void>((resolve) => this.waiters.push(resolve));
				continue;
			}
			const now = clock();
			const job = this.beginJob(now);
			const take = Math.min(this.bufferFree, data.length - offset);
			this.write(data.subarray(offset, offset + take));
			job.bytesReceived += take;
			job.lastByteAt = now;
			offset += take;
			this.emit();
		}
	}

	private peek(i: number): number {
		return this.buffer[(this.head + i) % this.buffer.length];
	}

	private consume(n: number): void {
		this.head = (this.head + n) % this.buffer.length;
		this.count -= n;
		if (n > 0 && this.waiters.length) {
			const waiters = this.waiters.splice(0);
			for (const resolve of waiters) resolve();
		}
	}

	private take(n: number): Uint8Array {
		const out = new Uint8Array(n);
		for (let i = 0; i < n; i++) out[i] = this.peek(i);
		this.consume(n);
		return out;
	}

	private command(name: string, now: number, detail?: string): void {
		if (!this.job) return;
		this.job.commands.set(name, (this.job.commands.get(name) ?? 0) + 1);
		this.log({ kind: 'command', at: now, name, ...(detail ? { detail } : {}) });
	}

	private darkness(dots: number): number {
		const pct = this.config.batteryPct;
		// 2S Li-ion pack, roughly 6.6 V empty to 8.4 V full (asumsi).
		const energy = Math.min(1, Math.max(0, (pct - 3) / 32));
		const demand = 0.55 + 0.45 * (dots / DOTS_PER_LINE);
		const heat = this.headTempC > 55 ? 1 - (this.headTempC - 55) / 40 : 1;
		return Math.max(0.08, Math.min(1, (0.35 + 0.65 * energy) / demand) * heat);
	}

	private pushRow(bits: Uint8Array | null, now: number): number {
		const dots = bits ? countDots(bits) : 0;
		if (this.job) this.job.lastRowAt = now;
		this.rows.push({ bits, darkness: bits ? this.darkness(dots) : 1, restart: false });
		this.config.paperMm = Math.max(0, this.config.paperMm - 1 / DOTS_PER_MM);
		this.config.batteryPct = Math.max(0, this.config.batteryPct - dots * 1e-6 - 2e-6);
		// Solid black reaches the 65 °C cut-off after roughly 10 cm (asumsi).
		this.headTempC += dots * 1.3e-4;
		if (this.config.paperMm === 0) {
			this.status = 'paper-out';
			this.log({
				kind: 'error',
				at: now,
				message: 'Kertas habis: printer berhenti, lampu berkedip'
			});
		}
		if (this.config.batteryPct <= 3) {
			this.status = 'off';
			this.head = this.count = 0;
			this.parse = { mode: 'command' };
			if (this.job) this.job.resets++;
			this.log({
				kind: 'error',
				at: now,
				message: 'Baterai habis: printer mati, isi buffer hilang'
			});
		}
		return rowTimeMs(this.config.speedMmS, dots);
	}

	/** Advances the printer by dtMs of wall time. */
	tick(dtMs: number, now: number): void {
		this.headTempC = Math.max(25, this.headTempC - (this.headTempC - 25) * dtMs * 1e-4);
		if (this.status === 'off' || this.status === 'paper-out') {
			this.budgetMs = 0;
			this.finishIfIdle(now);
			this.emit();
			return;
		}
		if (this.status === 'overheat') {
			if (this.headTempC > 55) return this.emit();
			this.status = 'idle';
		} else if (this.headTempC > 65) {
			this.status = 'overheat';
			this.log({ kind: 'warning', at: now, message: 'Kepala terlalu panas: printer jeda' });
			return this.emit();
		}
		this.budgetMs = Math.min(this.budgetMs + dtMs, 250);
		let moved = false;
		while (this.budgetMs > 0) {
			const parse = this.parse;
			if (parse.mode === 'feed') {
				this.budgetMs -= this.pushRow(null, now);
				moved = true;
				if (--parse.dotsLeft <= 0) this.parse = { mode: 'command' };
			} else if (parse.mode === 'text') {
				const row = parse.rows[parse.next++];
				this.budgetMs -= this.pushRow(row.some((byte) => byte !== 0) ? row : null, now);
				moved = true;
				if (parse.next >= parse.rows.length)
					this.parse =
						parse.feedAfter > 0 ? { mode: 'feed', dotsLeft: parse.feedAfter } : { mode: 'command' };
			} else if (parse.mode === 'raster') {
				if (this.count < parse.bytesPerRow) break;
				const raw = this.take(parse.bytesPerRow);
				const row = new Uint8Array(BYTES_PER_LINE);
				row.set(raw.subarray(0, BYTES_PER_LINE));
				this.budgetMs -= this.pushRow(row, now);
				moved = true;
				if (--parse.rowsLeft <= 0) this.parse = { mode: 'command' };
			} else if (!parseMtp2Command(this.parserHost, now)) break;
			if ((this.status as Mtp2Status) === 'paper-out' || (this.status as Mtp2Status) === 'off')
				break;
		}
		if ((this.status as Mtp2Status) === 'paper-out' || (this.status as Mtp2Status) === 'off') {
			// Keep the fault status; the job stays open until the paper or battery is fixed.
		} else if (moved) {
			// A stop longer than a few rows leaves a visible band where the motor restarted.
			if (this.stalledSince !== null && now - this.stalledSince > 40) {
				this.rows[this.rows.length - 1].restart = true;
				if (this.job) this.job.stalls++;
			}
			this.stalledSince = null;
			this.status = 'printing';
		} else {
			if (this.status === 'printing' && this.job?.finishedAt === null) this.stalledSince = now;
			const waitingMidImage = this.parse.mode === 'raster';
			this.status = waitingMidImage || this.count > 0 ? 'starved' : 'idle';
			this.budgetMs = 0;
		}
		this.finishIfIdle(now);
		this.emit();
	}

	private finishIfIdle(now: number): void {
		const job = this.job;
		if (!job || job.finishedAt !== null) return;
		const quiet = this.count === 0 && this.parse.mode === 'command';
		if ((quiet || this.status === 'off') && now - job.lastByteAt > 1500) {
			job.finishedAt = now;
			this.stalledSince = null;
		}
	}

	/** Rows the head has passed that are already above the tear bar. */
	get visibleRowEnd(): number {
		return Math.max(this.tornAt, this.rows.length - this.config.headToTearMm * DOTS_PER_MM);
	}

	/** Tears at the bar; returns the torn piece. */
	tear(): PaperRow[] {
		const end = this.visibleRowEnd;
		const piece = this.rows.slice(this.tornAt, end);
		this.tornAt = end;
		this.emit();
		return piece;
	}
}

/** Compares what the head burned with the bitmap the app meant to print. */
export function verifyJob(
	printer: VirtualMtp2,
	job: Mtp2Job,
	expected: { width: number; height: number; bytes: Uint8Array }
): JobVerdict {
	return verifyMtp2Job(printer, job, expected);
}
