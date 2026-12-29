<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import {
		buildSampleReceipt,
		DEFAULT_RECEIPT_SETTINGS,
		loadReceiptSettings
	} from '$lib/utils/receiptPrint';
	import { renderReceipt, romGlyph } from '$lib/utils/receiptRaster';
	import type { ReceiptData } from '$lib/utils/receiptLayout';
	import {
		disconnectBluetooth,
		testPrintUnified,
		type PaperSize,
		type PrinterMethod,
		type PrintMode,
		type AndroidPrinterApp
	} from '$lib/services/printerEngine';
	import {
		DOTS_PER_MM,
		VirtualMtp2,
		verifyJob,
		type JobVerdict,
		type Mtp2Job
	} from '$lib/dev/printerSim/mtp2';
	import {
		DEFAULT_LINK_SETTINGS,
		installPrinterSim,
		type LinkEvent,
		type LinkSettings,
		type LinkStats
	} from '$lib/dev/printerSim/transports';
	import { createPaperRenderer } from './paperCanvas';
	import { buildPrinterChecks, STATUS_LABEL } from './simChecks';
	import PrinterSimControls from './PrinterSimControls.svelte';
	import PrinterSimResults from './PrinterSimResults.svelte';

	const printer = new VirtualMtp2();
	// The app preview draws printer-font text with the same glyphs, so the dot check stays exact.
	printer.glyph = romGlyph;
	const paperRenderer = createPaperRenderer(printer);
	let settings: LinkSettings = $state(structuredClone(DEFAULT_LINK_SETTINGS));

	let method: PrinterMethod = $state('bluetooth');
	let androidApp: AndroidPrinterApp = $state('rawbt');
	let paperSize: PaperSize = $state('58mm');
	let printMode: PrintMode = $state('text');
	let version = $state(0);
	let events: LinkEvent[] = $state([]);
	let stats: LinkStats | null = $state(null);
	let busy = $state(false);
	let appResult: { ok: boolean; message: string } | null = $state(null);
	let verdict: JobVerdict | null = $state(null);
	let runJobs: Mtp2Job[] = $state([]);
	let zoom = $state(1.5);
	let showDiff = $state(true);
	let torn: string[] = $state([]);
	let chooser: {
		kind: 'bluetooth' | 'usb';
		names: string[];
		resolve: (i: number | null) => void;
	} | null = $state(null);

	let paperCanvas: HTMLCanvasElement | undefined = $state();
	let paperScroll: HTMLDivElement | undefined = $state();
	let reference: { width: number; height: number; bytes: Uint8Array } | null = $state.raw(null);
	let runStart = 0;
	let jobsBefore = 0;
	let frame = 0;
	let uninstall: (() => void) | null = null;
	let savedConfig: string | null = null;

	const t0 = performance.now();
	const fmtTime = (at: number) => `${((at - t0) / 1000).toFixed(2)}s`;

	function log(event: Omit<LinkEvent, 'at'>) {
		events = [...events.slice(-300), { ...event, at: performance.now() }];
	}

	function loop(last: number) {
		frame = requestAnimationFrame((now) => {
			printer.tick(Math.min(100, now - last), now);
			checkRun();
			version++;
			paperRenderer.render({
				paperCanvas,
				paperScroll,
				job: runJobs[0],
				verdict,
				showDiff
			});
			loop(now);
		});
	}

	function checkRun() {
		if (!busy && runStart === 0) return;
		runJobs = printer.jobs.slice(jobsBefore);
		const job = runJobs[0];
		if (!busy && job?.finishedAt !== null && job && reference && !verdict)
			verdict = verifyJob(printer, job, reference);
	}

	async function receiptData(): Promise<ReceiptData> {
		const stored = await loadReceiptSettings();
		return buildSampleReceipt(stored ?? DEFAULT_RECEIPT_SETTINGS);
	}

	let data: ReceiptData | null = $state.raw(null);

	async function print() {
		if (busy || !data) return;
		busy = true;
		appResult = null;
		verdict = null;
		runStart = performance.now();
		jobsBefore = printer.jobs.length;
		runJobs = [];
		stats = null;
		log({
			channel: 'App',
			level: 'info',
			message: `Cetak via ${method}${method === 'intent' ? ` (${androidApp})` : ''}, kertas ${paperSize}`
		});
		// The click's user activation must reach requestDevice untouched, so the app call goes first.
		const job = testPrintUnified(method, paperSize, data, androidApp, printMode);
		// The print-intent helper always prints the picture, exactly as executePrint decides.
		const htmlOnly = method === 'intent' && androidApp !== 'rawbt';
		reference = (await renderReceipt(data, paperSize, htmlOnly ? 'image' : printMode)).bitmap;
		try {
			await job;
			appResult = { ok: true, message: 'App melaporkan cetak terkirim tanpa error.' };
		} catch (error) {
			appResult = { ok: false, message: error instanceof Error ? error.message : String(error) };
			log({ channel: 'App', level: 'error', message: appResult.message });
		} finally {
			busy = false;
		}
	}

	function choose(kind: 'bluetooth' | 'usb', names: string[]) {
		return new Promise<number | null>((resolve) => (chooser = { kind, names, resolve }));
	}

	function pick(index: number | null) {
		chooser?.resolve(index);
		chooser = null;
	}

	function tear() {
		const dataUrl = paperRenderer.tear();
		if (!dataUrl) return;
		torn = [dataUrl, ...torn].slice(0, 6);
	}

	function resetLink() {
		disconnectBluetooth();
	}

	onMount(async () => {
		try {
			savedConfig = localStorage.getItem('pos_printer_config');
		} catch {
			savedConfig = null;
		}
		uninstall = installPrinterSim({
			printer,
			settings,
			choose,
			log,
			stats: (s) => (stats = { ...s })
		});
		data = await receiptData();
		loop(performance.now());
	});

	onDestroy(() => {
		cancelAnimationFrame(frame);
		disconnectBluetooth();
		uninstall?.();
		chooser?.resolve(null);
		// Pairing inside the simulator must not change the real printer choice.
		try {
			if (savedConfig === null) localStorage.removeItem('pos_printer_config');
			else localStorage.setItem('pos_printer_config', savedConfig);
		} catch {
			// Penyimpanan diblokir: tidak ada yang perlu dipulihkan.
		}
	});

	const live = $derived.by(() => {
		void version;
		const job = runJobs[0];
		const transferMs = stats?.endedAt ? stats.endedAt - stats.startedAt : null;
		const printMs = job?.lastRowAt ? job.lastRowAt - job.startedAt : null;
		return {
			status: printer.status,
			battery: printer.config.batteryPct,
			paperM: printer.config.paperMm / 1000,
			buffer: printer.bufferUsed,
			bufferSize: printer.config.bufferBytes,
			temp: printer.headTempC,
			job,
			transferMs,
			printMs,
			hiddenRows: printer.rows.length - printer.visibleRowEnd,
			visibleRows: printer.visibleRowEnd - printer.tornAt
		};
	});

	const checks = $derived.by(() => {
		void version;
		return buildPrinterChecks({ appResult, runJobs, runStart, busy, stats, verdict });
	});

	const ledClass = $derived(
		live.status === 'off'
			? 'bg-slate-600'
			: live.status === 'paper-out' || live.status === 'overheat'
				? 'animate-pulse bg-orange-500'
				: live.status === 'printing' || live.status === 'starved'
					? 'bg-sky-400'
					: 'bg-emerald-400'
	);
</script>

<svelte:head><title>Simulator MTP-II</title></svelte:head>

<div class="min-h-dvh bg-slate-100 p-4 text-sm text-slate-800">
	<h1 class="mb-1 text-lg font-bold">Simulator printer MTP-II</h1>
	<p class="mb-4 max-w-3xl text-xs text-slate-500">
		Kode cetak asli app (testPrintUnified → renderReceipt → ESC/POS gambar atau teks → jalur kirim)
		berjalan apa adanya. Yang disimulasikan hanya perangkat keras: Bluetooth, USB, server lokal,
		aplikasi Android, dan printernya. Halaman ini hanya ada di mode dev.
	</p>

	<div class="grid gap-4 lg:grid-cols-[260px_1fr_340px]">
		<PrinterSimControls
			bind:method
			bind:androidApp
			bind:paperSize
			bind:printMode
			bind:settings
			{printer}
			battery={live.battery}
			paperM={live.paperM}
			{busy}
			hasData={Boolean(data)}
			onResetLink={resetLink}
			onPrint={print}
		/>

		<!-- Printer -->
		<section class="flex flex-col items-center rounded-xl bg-white p-3 shadow-sm">
			<div class="mb-2 flex w-full items-center justify-between text-xs">
				<label class="flex items-center gap-2"
					>Zoom
					<input type="range" min="0.5" max="3" step="0.25" bind:value={zoom} />
					{zoom}×
				</label>
				<label class="flex items-center gap-1"
					><input type="checkbox" bind:checked={showDiff} /> Tandai beda</label
				>
				<button
					type="button"
					class="rounded border px-2 py-1"
					onclick={tear}
					disabled={live.visibleRows === 0}>Sobek kertas</button
				>
			</div>
			<div
				bind:this={paperScroll}
				class="flex max-h-[65dvh] w-full flex-col items-center overflow-auto pt-4"
			>
				<!-- Spacer keeps the paper on the printer without hiding its top when it overflows. -->
				<div class="flex-1"></div>
				<canvas
					bind:this={paperCanvas}
					class="block shadow-[0_0_6px_rgba(0,0,0,0.15)]"
					style="width: calc(58mm * {zoom}); height: calc({live.visibleRows /
						DOTS_PER_MM}mm * {zoom}); image-rendering: pixelated"
				></canvas>
				<!-- Gigi sobek + badan printer -->
				<div
					class="h-1.5 bg-slate-500"
					style="width: calc(62mm * {zoom}); clip-path: polygon(0 100%, 2% 0, 4% 100%, 6% 0, 8% 100%, 10% 0, 12% 100%, 14% 0, 16% 100%, 18% 0, 20% 100%, 22% 0, 24% 100%, 26% 0, 28% 100%, 30% 0, 32% 100%, 34% 0, 36% 100%, 38% 0, 40% 100%, 42% 0, 44% 100%, 46% 0, 48% 100%, 50% 0, 52% 100%, 54% 0, 56% 100%, 58% 0, 60% 100%, 62% 0, 64% 100%, 66% 0, 68% 100%, 70% 0, 72% 100%, 74% 0, 76% 100%, 78% 0, 80% 100%, 82% 0, 84% 100%, 86% 0, 88% 100%, 90% 0, 92% 100%, 94% 0, 96% 100%, 98% 0, 100% 100%)"
				></div>
			</div>
			<div class="rounded-b-2xl bg-slate-800 p-3 text-slate-200" style="width: calc(78mm * {zoom})">
				<div class="flex items-center justify-between text-xs">
					<span class="font-bold tracking-wide">MTP-II</span>
					<span class="flex items-center gap-1.5"
						><span class="h-2.5 w-2.5 rounded-full {ledClass}"></span>{STATUS_LABEL[
							live.status
						]}</span
					>
				</div>
				<div class="mt-2 grid grid-cols-2 gap-1 text-[11px] text-slate-400">
					<span>Baterai {live.battery.toFixed(1)}%</span>
					<span>Kertas {live.paperM.toFixed(2)} m</span>
					<span>Buffer {live.buffer}/{live.bufferSize} B</span>
					<span>Kepala {live.temp.toFixed(0)} °C</span>
				</div>
				<div class="mt-1 h-1 w-full rounded bg-slate-700">
					<div
						class="h-1 rounded bg-sky-400"
						style="width: {(live.buffer / live.bufferSize) * 100}%"
					></div>
				</div>
				{#if live.hiddenRows > 0}
					<div class="mt-1 text-[11px] text-slate-500">
						{(live.hiddenRows / DOTS_PER_MM).toFixed(1)} mm kertas masih di dalam printer (kepala → gigi
						sobek).
					</div>
				{/if}
			</div>
			{#if torn.length}
				<div class="mt-3 w-full border-t pt-2">
					<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">
						Struk yang sudah disobek
					</div>
					<div class="flex gap-2 overflow-x-auto">
						{#each torn as url, i (url)}
							<img src={url} alt="Struk sobekan {i + 1}" style="width: 58mm" class="shadow" />
						{/each}
					</div>
				</div>
			{/if}
		</section>

		<PrinterSimResults
			{checks}
			job={live.job}
			{stats}
			transferMs={live.transferMs}
			printMs={live.printMs}
			referenceHeight={reference ? reference.height : null}
			{events}
			{fmtTime}
		/>
	</div>
</div>

{#if chooser}
	<div
		class="fixed inset-0 z-50 flex items-center justify-center bg-black/40"
		role="dialog"
		aria-modal="true"
		aria-labelledby="chooser-title"
	>
		<div class="w-80 rounded-lg bg-white p-4 shadow-xl">
			<h2 id="chooser-title" class="mb-2 font-semibold">
				{chooser.kind === 'bluetooth'
					? 'localhost ingin menyambung ke perangkat Bluetooth'
					: 'localhost ingin menyambung ke perangkat USB'}
			</h2>
			{#if chooser.names.length === 0}
				<p class="py-4 text-center text-xs text-slate-500">
					Mencari perangkat… Tidak ada perangkat yang kompatibel ditemukan.
				</p>
			{/if}
			{#each chooser.names as name, i (name)}
				<button
					type="button"
					class="mb-1 block w-full rounded border p-2 text-left hover:bg-slate-50"
					onclick={() => pick(i)}>{name}</button
				>
			{/each}
			<div class="mt-2 text-right">
				<button
					type="button"
					class="rounded px-3 py-1 text-slate-600 hover:bg-slate-100"
					onclick={() => pick(null)}>Batal</button
				>
			</div>
		</div>
	</div>
{/if}
