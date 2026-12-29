/**
 * ESC/POS firmware command parser for the Virtual MTP-II simulator.
 */

import {
	renderRomLine,
	ROM_CELL_WIDTH,
	type RomChar,
	type RomGlyph
} from '../../utils/receiptText.js';
import {
	BYTES_PER_LINE,
	DOTS_PER_LINE,
	RESET_STYLE,
	type Mtp2Event,
	type ParseState,
	type TextStyle
} from './mtp2Model.js';

export interface Mtp2ParserHost {
	count(): number;
	defaultLineSpacingDots(): number;
	readonly glyph: RomGlyph;
	style: TextStyle;
	lineSpacingDots: number;
	lineChars: RomChar[];
	lineAlign: TextStyle['align'];
	peek(i: number): number;
	consume(n: number): void;
	take(n: number): Uint8Array;
	command(name: string, now: number, detail?: string): void;
	log(event: Mtp2Event): void;
	setParse(state: ParseState): void;
}

/**
 * Prints the pending text line and moves the paper `dots` from the line's top, the way LF,
 * ESC J, and ESC d do; a line taller than the move pushes the paper by its own height.
 */
function printLine(host: Mtp2ParserHost, dots: number, now: number): void {
	if (host.lineChars.length === 0) {
		if (dots > 0) host.setParse({ mode: 'feed', dotsLeft: dots });
		return;
	}
	const chars = host.lineChars;
	host.lineChars = [];
	const width = chars.reduce((sum, c) => sum + ROM_CELL_WIDTH * c.scaleX, 0);
	host.command('teks', now, `"${String.fromCharCode(...chars.map((c) => c.code))}"`);
	if (width > DOTS_PER_LINE)
		host.log({
			kind: 'error',
			at: now,
			message: `Baris teks ${width} dot lebih lebar dari kepala ${DOTS_PER_LINE} dot; sisi kanan terpotong`
		});
	const rows = renderRomLine(chars, host.lineAlign, DOTS_PER_LINE, host.glyph);
	host.setParse({ mode: 'text', rows, next: 0, feedAfter: Math.max(0, dots - rows.length) });
}

/** Parses one command if its bytes are all present. Returns false when it must wait. */
export function parseMtp2Command(host: Mtp2ParserHost, now: number): boolean {
	if (host.count() === 0) return false;
	const b0 = host.peek(0);
	if (b0 === 0x0a) {
		host.consume(1);
		host.command('LF', now);
		printLine(host, host.lineSpacingDots, now);
		return true;
	}
	if (b0 === 0x1b) {
		if (host.count() < 2) return false;
		const b1 = host.peek(1);
		if (b1 === 0x40) {
			host.consume(2);
			host.command('ESC @', now, 'reset printer');
			host.style = { ...RESET_STYLE };
			host.lineSpacingDots = host.defaultLineSpacingDots();
			host.lineChars = [];
			return true;
		}
		if (b1 === 0x45) {
			if (host.count() < 3) return false;
			const n = host.peek(2);
			host.consume(3);
			host.style.bold = (n & 1) === 1;
			host.command('ESC E', now, host.style.bold ? 'tebal' : 'normal');
			return true;
		}
		if (b1 === 0x32) {
			host.consume(2);
			host.lineSpacingDots = host.defaultLineSpacingDots();
			host.command('ESC 2', now);
			return true;
		}
		if (b1 === 0x61 || b1 === 0x4a || b1 === 0x64 || b1 === 0x33 || b1 === 0x21) {
			if (host.count() < 3) return false;
			const n = host.peek(2);
			host.consume(3);
			if (b1 === 0x61) {
				host.command('ESC a', now, ['kiri', 'tengah', 'kanan'][n] ?? `n=${n}`);
				const align = (['left', 'center', 'right'] as const)[n % 48];
				if (align) host.style.align = align;
			} else if (b1 === 0x4a) {
				host.command('ESC J', now, `${n} dot`);
				printLine(host, n, now);
			} else if (b1 === 0x64) {
				host.command('ESC d', now, `${n} baris`);
				printLine(host, n * host.lineSpacingDots, now);
			} else if (b1 === 0x33) {
				host.lineSpacingDots = n;
				host.command('ESC 3', now, `n=${n}`);
			} else host.command('ESC !', now, `n=${n}`);
			return true;
		}
	}
	if (b0 === 0x1d) {
		if (host.count() < 2) return false;
		const b1 = host.peek(1);
		if (b1 === 0x21) {
			if (host.count() < 3) return false;
			const n = host.peek(2);
			host.consume(3);
			host.style.scaleX = ((n >> 4) & 7) + 1;
			host.style.scaleY = (n & 7) + 1;
			host.command('GS !', now, `${host.style.scaleX}×${host.style.scaleY}`);
			return true;
		}
		if (b1 === 0x76) {
			if (host.count() < 8) return false;
			const header = host.take(8);
			const bytesPerRow = header[4] | (header[5] << 8);
			const rows = header[6] | (header[7] << 8);
			host.command('GS v 0', now, `${bytesPerRow * 8}×${rows} dot`);
			if (header[2] !== 0x30 || header[3] !== 0)
				host.log({
					kind: 'warning',
					at: now,
					message: `GS v ${header[2]} m=${header[3]}: mode skala raster tidak dijamin didukung MTP-II`
				});
			if (bytesPerRow > BYTES_PER_LINE)
				host.log({
					kind: 'error',
					at: now,
					message: `Gambar ${bytesPerRow * 8} dot lebih lebar dari kepala ${DOTS_PER_LINE} dot; sisi kanan terpotong`
				});
			if (rows > 0 && bytesPerRow > 0)
				host.setParse({ mode: 'raster', bytesPerRow, rowsLeft: rows });
			return true;
		}
		if (b1 === 0x56) {
			if (host.count() < 3) return false;
			const m = host.peek(2);
			const length = m === 65 || m === 66 ? 4 : 3;
			if (host.count() < length) return false;
			host.consume(length);
			host.command('GS V', now, 'diabaikan: MTP-II tidak punya pemotong');
			return true;
		}
	}
	if (b0 === 0x10 && host.count() >= 3 && host.peek(1) === 0x04) {
		host.consume(3);
		host.command('DLE EOT', now, 'status realtime');
		return true;
	}
	host.consume(1);
	if (b0 >= 0x20 && b0 < 0x7f) {
		// ESC a only takes effect at the start of a line, as on Epson-compatible firmware.
		if (host.lineChars.length === 0) host.lineAlign = host.style.align;
		const { bold, scaleX, scaleY } = host.style;
		host.lineChars.push({ code: b0, bold, scaleX, scaleY });
	} else {
		host.command('tidak dikenal', now);
		host.log({
			kind: 'error',
			at: now,
			message: `Byte 0x${b0.toString(16).padStart(2, '0')} bukan perintah yang dikenal MTP-II`
		});
	}
	return true;
}
