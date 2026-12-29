<script lang="ts">
	import type {
		AndroidPrinterApp,
		PaperSize,
		PrinterMethod,
		PrintMode
	} from '$lib/services/printerEngine';
	import type { VirtualMtp2 } from '$lib/dev/printerSim/mtp2';
	import type { LinkSettings } from '$lib/dev/printerSim/transports';

	let {
		method = $bindable(),
		androidApp = $bindable(),
		paperSize = $bindable(),
		printMode = $bindable(),
		settings = $bindable(),
		printer,
		battery,
		paperM,
		busy,
		hasData,
		onResetLink,
		onPrint
	}: {
		method: PrinterMethod;
		androidApp: AndroidPrinterApp;
		paperSize: PaperSize;
		printMode: PrintMode;
		settings: LinkSettings;
		printer: VirtualMtp2;
		battery: number;
		paperM: number;
		busy: boolean;
		hasData: boolean;
		onResetLink: () => void;
		onPrint: () => void;
	} = $props();
</script>

<!-- Kontrol -->
<section class="space-y-3 rounded-xl bg-white p-3 shadow-sm">
	<div>
		<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">Metode app</div>
		{#each [['bluetooth', 'Bluetooth (Web Bluetooth/BLE)'], ['usb', 'USB (WebUSB)'], ['intent', 'Aplikasi Android'], ['server', 'Server Lokal (PC)']] as [value, label] (value)}
			<label class="flex items-center gap-2 py-0.5">
				<input type="radio" bind:group={method} {value} onchange={onResetLink} disabled={busy} />
				{label}
			</label>
		{/each}
		{#if method === 'intent'}
			<select
				aria-label="Aplikasi Android"
				class="mt-1 w-full rounded border p-1"
				bind:value={androidApp}
				disabled={busy}
			>
				<option value="rawbt">RawBT</option>
				<option value="print-intent">print-intent</option>
			</select>
		{/if}
	</div>
	<label class="block">
		Perangkat kasir
		<select class="w-full rounded border p-1" bind:value={settings.device} disabled={busy}>
			<option value="android">HP Android (Chrome)</option>
			<option value="pc">PC (Chrome)</option>
		</select>
	</label>
	<label class="block">
		Ukuran kertas di Pengaturan app
		<select class="w-full rounded border p-1" bind:value={paperSize} disabled={busy}>
			<option value="58mm">58 mm</option>
			<option value="80mm">80 mm (salah untuk MTP-II)</option>
		</select>
	</label>
	<label class="block">
		Mode cetak di Pengaturan app
		<select class="w-full rounded border p-1" bind:value={printMode} disabled={busy}>
			<option value="image">Gambar penuh</option>
			<option value="text">Teks printer + logo</option>
		</select>
	</label>
	<label class="block">
		Profil Bluetooth MTP-II
		<select
			class="w-full rounded border p-1"
			bind:value={settings.bleProfile}
			onchange={onResetLink}
			disabled={busy}
		>
			<option value="ae00">BLE, service 0xAE00</option>
			<option value="unknown-uuid">BLE, service 0xFF00 (tak dikenal app)</option>
			<option value="spp-only">Bluetooth klasik saja (SPP)</option>
		</select>
	</label>

	<div class="border-t pt-2">
		<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">Kondisi printer</div>
		<label class="block"
			>Baterai {battery.toFixed(0)}%
			<input
				type="range"
				min="0"
				max="100"
				class="w-full"
				value={battery}
				oninput={(e) => printer.reconfigure({ batteryPct: Number(e.currentTarget.value) })}
			/>
		</label>
		<label class="block"
			>Sisa kertas (cm)
			<input
				type="number"
				min="0"
				class="w-full rounded border p-1"
				value={Math.round(paperM * 100)}
				onchange={(e) => printer.reconfigure({ paperMm: Number(e.currentTarget.value) * 10 })}
			/>
		</label>
		<label class="block"
			>Kecepatan {printer.config.speedMmS} mm/s
			<input
				type="range"
				min="50"
				max="80"
				class="w-full"
				value={printer.config.speedMmS}
				oninput={(e) => printer.reconfigure({ speedMmS: Number(e.currentTarget.value) })}
			/>
		</label>
		<label class="block"
			>Buffer masukan (KB, asumsi)
			<input
				type="number"
				min="1"
				max="64"
				class="w-full rounded border p-1"
				value={printer.config.bufferBytes / 1024}
				onchange={(e) =>
					printer.reconfigure({
						bufferBytes: Math.max(1, Number(e.currentTarget.value)) * 1024
					})}
			/>
		</label>
	</div>

	<div class="border-t pt-2">
		<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">Jalur (asumsi)</div>
		<label class="block"
			>Interval koneksi BLE (ms)
			<input
				type="number"
				min="7.5"
				max="100"
				step="2.5"
				class="w-full rounded border p-1"
				bind:value={settings.bleIntervalMs}
			/>
		</label>
		<label class="block"
			>Paket BLE per interval
			<input
				type="number"
				min="1"
				max="6"
				class="w-full rounded border p-1"
				bind:value={settings.blePacketsPerEvent}
			/>
		</label>
		<label class="block"
			>Kecepatan SPP (byte/detik)
			<input
				type="number"
				min="1000"
				step="1000"
				class="w-full rounded border p-1"
				bind:value={settings.sppBytesPerSecond}
			/>
		</label>
	</div>

	<div class="border-t pt-2">
		<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">Gangguan</div>
		<label class="block"
			>BLE putus setelah (KB, kosong = tidak)
			<input
				type="number"
				min="0"
				class="w-full rounded border p-1"
				bind:value={
					() => {
						const bytes = settings.faults.bleDisconnectAfterBytes;
						return bytes === null ? null : bytes / 1024;
					},
					(kb: number | null) =>
						(settings.faults.bleDisconnectAfterBytes =
							kb === null || Number.isNaN(kb) ? null : kb * 1024)
				}
			/>
		</label>
		<label class="flex gap-2"
			><input type="checkbox" bind:checked={settings.faults.usbDriverLocked} /> Driver Windows menguasai
			USB</label
		>
		<label class="flex gap-2"
			><input type="checkbox" bind:checked={settings.faults.serverDown} /> RawBT Print Server mati</label
		>
		<label class="flex gap-2"
			><input type="checkbox" bind:checked={settings.faults.rawBtMissing} /> Aplikasi helper belum terpasang</label
		>
	</div>

	<button
		type="button"
		class="w-full rounded-lg bg-pink-600 py-2 font-bold text-white disabled:opacity-50"
		onclick={onPrint}
		disabled={busy || !hasData}
	>
		{busy ? 'Mengirim…' : 'Cetak struk contoh'}
	</button>
	<p class="text-xs text-slate-500">
		Data: struk contoh dengan header toko dari Pengaturan (sama dengan tombol Tes Cetak).
	</p>
</section>
