import {
	BYTES_PER_LINE,
	DOTS_PER_MM,
	type JobVerdict,
	type Mtp2Job,
	type VirtualMtp2
} from '$lib/dev/printerSim/mtp2';

export const PAPER_DOTS = 58 * DOTS_PER_MM;
export const MARGIN_DOTS = 5 * DOTS_PER_MM;
export const PAPER_RGB = [247, 245, 238];
export const INK_RGB = [26, 26, 36];

function hash(x: number, y: number) {
	let h = (x * 374761393 + y * 668265263) | 0;
	h = Math.imul(h ^ (h >>> 13), 1274126177);
	return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

export function createPaperRenderer(printer: VirtualMtp2) {
	let offscreen: HTMLCanvasElement | null = null;
	let offscreenBase = 0;
	let drawnRows = 0;

	/** Paints burned rows onto the paper texture; nothing is copied from the app's own image. */
	function paintRows(upTo: number) {
		if (!offscreen) {
			offscreen = document.createElement('canvas');
			offscreen.width = PAPER_DOTS;
			offscreen.height = 2048;
		}
		const needed = upTo - offscreenBase;
		if (needed > offscreen.height) {
			const grown = document.createElement('canvas');
			grown.width = PAPER_DOTS;
			grown.height = Math.max(needed, offscreen.height * 2);
			grown.getContext('2d')!.drawImage(offscreen, 0, 0);
			offscreen = grown;
		}
		const ctx = offscreen.getContext('2d')!;
		for (let r = drawnRows; r < upTo; r++) {
			const row = printer.rows[r];
			const image = ctx.createImageData(PAPER_DOTS, 1);
			for (let x = 0; x < PAPER_DOTS; x++) {
				const grain = 0.985 + hash(x, r) * 0.015;
				let ink = 0;
				const dot = x - MARGIN_DOTS;
				if (
					row.bits &&
					dot >= 0 &&
					dot < BYTES_PER_LINE * 8 &&
					row.bits[dot >> 3] & (0x80 >> (dot & 7))
				)
					ink = row.darkness * (0.82 + hash(r, x) * 0.18);
				// Motor restart: a faint grey band across the printable width.
				if (row.restart && dot >= 0 && dot < BYTES_PER_LINE * 8) ink = Math.max(ink, 0.1);
				const i = x * 4;
				for (let c = 0; c < 3; c++)
					image.data[i + c] = (PAPER_RGB[c] - (PAPER_RGB[c] - INK_RGB[c]) * ink) * grain;
				image.data[i + 3] = 255;
			}
			ctx.putImageData(image, 0, r - offscreenBase);
		}
		drawnRows = Math.max(drawnRows, upTo);
	}

	function render(params: {
		paperCanvas: HTMLCanvasElement | undefined;
		paperScroll: HTMLDivElement | undefined;
		job: Mtp2Job | undefined;
		verdict: JobVerdict | null;
		showDiff: boolean;
	}) {
		const { paperCanvas, paperScroll, job, verdict, showDiff } = params;
		if (!paperCanvas) return;
		paintRows(printer.rows.length);
		const from = printer.tornAt;
		const to = printer.visibleRowEnd;
		const height = Math.max(1, to - from);
		if (paperCanvas.height !== height) {
			// Follow the paper as it comes out unless the viewer scrolled up to read it.
			const pinned =
				!paperScroll ||
				paperScroll.scrollHeight - paperScroll.scrollTop - paperScroll.clientHeight < 40;
			paperCanvas.height = height;
			if (pinned && paperScroll)
				queueMicrotask(() => paperScroll.scrollTo({ top: paperScroll.scrollHeight }));
		}
		paperCanvas.width = PAPER_DOTS;
		const ctx = paperCanvas.getContext('2d')!;
		ctx.fillStyle = `rgb(${PAPER_RGB.join(',')})`;
		ctx.fillRect(0, 0, PAPER_DOTS, height);
		if (offscreen && to > from)
			ctx.drawImage(
				offscreen,
				0,
				from - offscreenBase,
				PAPER_DOTS,
				to - from,
				0,
				0,
				PAPER_DOTS,
				to - from
			);
		if (showDiff && verdict && job) {
			ctx.fillStyle = 'rgba(220,38,38,0.35)';
			for (const r of verdict.mismatchRows) {
				const y = job.firstRow + r - from;
				if (y >= 0 && y < height) ctx.fillRect(MARGIN_DOTS, y, BYTES_PER_LINE * 8, 1);
			}
		}
	}

	function tear(): string | null {
		const piece = printer.tear();
		if (piece.length === 0 || !offscreen) return null;
		const canvas = document.createElement('canvas');
		canvas.width = PAPER_DOTS;
		canvas.height = piece.length;
		const start = printer.tornAt - piece.length;
		canvas
			.getContext('2d')!
			.drawImage(
				offscreen,
				0,
				start - offscreenBase,
				PAPER_DOTS,
				piece.length,
				0,
				0,
				PAPER_DOTS,
				piece.length
			);
		const dataUrl = canvas.toDataURL('image/png');
		// Drop torn rows from the texture so long sessions stay small.
		const kept = document.createElement('canvas');
		kept.width = PAPER_DOTS;
		kept.height = Math.max(2048, drawnRows - printer.tornAt);
		kept
			.getContext('2d')!
			.drawImage(
				offscreen,
				0,
				printer.tornAt - offscreenBase,
				PAPER_DOTS,
				drawnRows - printer.tornAt,
				0,
				0,
				PAPER_DOTS,
				drawnRows - printer.tornAt
			);
		offscreen = kept;
		offscreenBase = printer.tornAt;
		return dataUrl;
	}

	return { render, tear };
}
