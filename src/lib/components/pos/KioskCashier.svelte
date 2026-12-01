<script lang="ts">
	import type { KioskCashierSession } from '$lib/types/kioskCashier';
	import type { ReceiptSnapshot } from '$lib/utils/receiptSnapshot';
	import {
		clearKioskPosSession,
		hasStoredKioskPosSession,
		hasUsableKioskCatalog,
		rememberKioskPosSession
	} from '$lib/auth/kioskPosSession';
	import { verifyKioskOfflineShell } from '$lib/services/kioskOfflineReadiness';
	import { getOfflineSessionRevision, clearOfflineSessionSnapshot } from '$lib/auth/offlineSession';
	import { goto } from '$app/navigation';
	import { onMount } from 'svelte';
	import { logoutSession } from '$lib/services/sessionService';
	import {
		enqueueKioskSale,
		getQueuedKioskSales,
		isKioskQueueFull,
		syncKioskSales,
		verifyKioskQueueStorage,
		type KioskConfirmedSale,
		type KioskSaleIntent
	} from '$lib/services/kioskSaleOutbox';
	let hydrated = $state(false);
	let disconnected = $state(false);
	let revoked = $state(false);
	let clock = $state(Date.now());
	let shellReady = $state<boolean | null>(null);
	let outboxReady = $state<boolean | null>(null);
	let probing = false;
	let revision: string | null;
	let mounted = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	onMount(() => {
		mounted = true;
		hydrated = true;
		revision = getOfflineSessionRevision();
		if (!atPos) rememberKioskPosSession(data.user);
		disconnected = !navigator.onLine;
		const wake = () => {
			if (!revoked) void deliverSales();
		};
		const refreshReadiness = () => {
			clock = Date.now();
			void probeReadiness();
		};
		const online = () => {
			disconnected = false;
			refreshReadiness();
			wake();
		};
		const offline = () => {
			disconnected = true;
			refreshReadiness();
		};
		const confirmRevision = () => {
			if (getOfflineSessionRevision() !== revision) revoked = true;
		};
		wake();
		window.addEventListener('online', online);
		window.addEventListener('offline', offline);
		window.addEventListener('storage', confirmRevision);
		document.addEventListener('visibilitychange', refreshReadiness);
		navigator.serviceWorker?.addEventListener('controllerchange', refreshReadiness);
		refreshReadiness();
		// Registration may be installing when the first tab is opened; do not claim readiness yet.
		const readinessTimer = window.setInterval(() => {
			clock = Date.now();
			if (shellReady !== true && navigator.onLine && 'serviceWorker' in navigator)
				void probeReadiness(false);
		}, 2_000);
		return () => {
			mounted = false;
			window.removeEventListener('online', online);
			window.removeEventListener('offline', offline);
			window.removeEventListener('storage', confirmRevision);
			document.removeEventListener('visibilitychange', refreshReadiness);
			navigator.serviceWorker?.removeEventListener('controllerchange', refreshReadiness);
			window.clearInterval(readinessTimer);
			clearTimeout(timer);
		};
	});
	let {
		data,
		form,
		atPos = false,
		usingSnapshot = false,
		checkoutBlocked = false
	}: {
		data: { user: KioskCashierSession; operationId: string };
		form?: {
			message?: string;
			receipt?: ReceiptSnapshot;
			receiptId?: string;
			orderNumber?: number;
			saleId?: unknown;
		} | null;
		atPos?: boolean;
		usingSnapshot?: boolean;
		checkoutBlocked?: boolean;
	} = $props();
	let queued = $state<Awaited<ReturnType<typeof getQueuedKioskSales>>>([]);
	let draftCatalog = $state<{
		products: KioskCashierSession['products'];
		expiresAt: number | null;
	} | null>(null);
	const offline = $derived(disconnected || usingSnapshot);
	const canChangeShift = $derived(hydrated && !offline && !checkoutBlocked && !revoked);
	const prepared = $derived(shellReady === true && outboxReady === true);
	const queueFull = $derived(isKioskQueueFull(queued.length));
	const saleBlock = $derived(
		checkoutBlocked || revoked || data.user.expiresAt <= clock
			? 'Status toko atau sesi berubah. Perbarui sebelum menerima pembayaran.'
			: !hasUsableKioskCatalog(data.user, clock) ||
				  (draftCatalog && (draftCatalog.expiresAt ?? 0) <= clock)
				? 'Katalog belum siap atau sudah kedaluwarsa. Perbarui sebelum menerima pembayaran.'
				: queueFull
					? 'Antrean penjualan di HP penuh. Sambungkan internet untuk mengirimnya.'
					: outboxReady === false
						? 'Penyimpanan transaksi di HP belum bisa digunakan.'
						: null
	);
	const readinessText = $derived(
		saleBlock ??
			(!hydrated || shellReady === null || outboxReady === null
				? 'Menyiapkan kasir…'
				: !prepared || !hasStoredKioskPosSession(data.user)
					? 'Perangkat belum siap membuka ulang kasir tanpa internet.'
					: data.user.shiftStatus.state === 'closed'
						? 'Katalog siap · Toko belum buka.'
						: data.user.shiftStatus.state !== 'open'
							? 'Status toko belum terkonfirmasi.'
							: offline
								? 'Tanpa koneksi · Penjualan disimpan di HP.'
								: 'Siap jualan tanpa internet')
	);

	async function probeReadiness(recheckOutbox = true) {
		if (probing || revoked) return;
		probing = true;
		try {
			const [shell, outbox] = await Promise.all([
				verifyKioskOfflineShell(),
				recheckOutbox || outboxReady === null ? verifyKioskQueueStorage() : outboxReady
			]);
			if (mounted && !revoked) {
				shellReady = shell;
				outboxReady = outbox;
			}
		} finally {
			probing = false;
		}
	}

	function guardShiftForm(event: SubmitEvent) {
		if (!canChangeShift || !navigator.onLine) event.preventDefault();
	}
	const newLine = (key: number) => ({
		key,
		productId: '',
		qty: 1,
		portion: 'reguler',
		addOnIds: [] as string[]
	});
	let cart = $state([newLine(0)]);
	const products = $derived(draftCatalog?.products ?? data.user.products);
	$effect(() => {
		if (!cart.some((line) => line.productId)) draftCatalog = null;
	});
	function linePrice(line: ReturnType<typeof newLine>) {
		const product = products.find((item) => item.id === line.productId);
		if (!product) return 0;
		return (
			(line.portion === 'jumbo' ? (product.hargaJumbo ?? 0) : product.harga) +
			product.addOns
				.filter((extra) => line.addOnIds.includes(extra.id))
				.reduce((sum, extra) => sum + extra.harga, 0)
		);
	}
	let nextLine = 1;
	let payment = $state('tunai');
	const cartReady = $derived(
		cart.every((line) => products.some((item) => item.id === line.productId))
	);
	const cartTotal = $derived(
		cart.reduce((sum, line) => sum + linePrice(line) * (line.qty || 0), 0)
	);
	const rupiah = (value: number) => `Rp${value.toLocaleString('id-ID')}`;
	let busy = $state(false),
		message = $state('');
	let savingSale = $state(false);
	let saleStatus = $state('');
	let confirmed = $state<KioskConfirmedSale | null>(null);
	let lastSaleId: string | null = null;
	const receipt = $derived(confirmed?.receipt ?? form?.receipt);
	const saleScope = () => ({ branch: data.user.branch, userId: data.user.userId });

	async function deliverSales() {
		if (revoked) return;
		clearTimeout(timer);
		try {
			const scope = saleScope();
			const delivered = await syncKioskSales(scope);
			queued = await getQueuedKioskSales(scope);
			const latest = lastSaleId ? delivered.get(lastSaleId) : [...delivered.values()].at(-1);
			if (latest) {
				confirmed = latest;
				saleStatus = 'Penjualan diterima. Menunggu sinkronisasi ke laporan.';
			}
			if (mounted && navigator.onLine && !revoked) {
				const next = Math.min(...queued.filter((item) => !item.review).map((item) => item.retryAt));
				if (Number.isFinite(next)) {
					clearTimeout(timer);
					timer = setTimeout(() => void deliverSales(), Math.max(250, next - Date.now()));
				}
			}
		} catch {
			// The intent remains in IndexedDB until an authoritative receipt is confirmed.
			saleStatus ||= 'Penjualan belum bisa dikirim. Coba lagi saat koneksi tersedia.';
		}
	}

	async function saveSale(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		clock = Date.now();
		if (saleBlock || savingSale || !cartReady || data.user.shiftStatus.state !== 'open') return;
		if (getOfflineSessionRevision() !== revision) {
			revoked = true;
			return;
		}
		const fields = new FormData(event.currentTarget);
		const cash = payment === 'tunai' ? Number(fields.get('cash')) : cartTotal;
		const qrisConfirmed = fields.get('qrisConfirmed') === 'yes';
		if (
			!Number.isSafeInteger(cartTotal) ||
			cartTotal <= 0 ||
			!Number.isSafeInteger(cash) ||
			cash < cartTotal ||
			(payment === 'qris' && !qrisConfirmed)
		) {
			saleStatus = 'Periksa nominal dan konfirmasi pembayaran.';
			return;
		}
		const sale: KioskSaleIntent = {
			id: crypto.randomUUID(),
			shiftId: data.user.shiftStatus.id,
			payment: payment === 'qris' ? 'qris' : 'tunai',
			cash,
			qrisConfirmed,
			lines: cart.map((line) => ({
				productId: line.productId,
				qty: line.qty,
				unitPrice: linePrice(line),
				portion: line.portion === 'jumbo' ? 'jumbo' : 'reguler',
				addOnIds: [...line.addOnIds]
			}))
		};
		const saleForm = event.currentTarget;
		savingSale = true;
		try {
			await enqueueKioskSale(saleScope(), sale);
		} catch (cause) {
			saleStatus =
				'Gagal menyimpan di HP. ' +
				(cause instanceof Error ? cause.message : 'Periksa penyimpanan perangkat.');
			return;
		} finally {
			savingSale = false;
		}
		lastSaleId = sale.id;
		confirmed = null;
		cart = [newLine(nextLine++)];
		payment = 'tunai';
		saleForm.reset();
		saleStatus = 'Tersimpan di HP, belum masuk laporan.';
		void deliverSales();
	}
	async function logout() {
		busy = true;
		try {
			const ok = await logoutSession();
			if (!ok) throw new Error();
			clearKioskPosSession();
			clearOfflineSessionSnapshot();
			await goto('/login');
		} catch {
			message = 'Logout belum terkonfirmasi. Coba lagi.';
		} finally {
			busy = false;
		}
	}
</script>

<main data-hydrated={hydrated} class="page-content mx-auto max-w-lg p-6">
	<h1 class="text-xl font-bold">Kasir</h1>
	<p role="status" class="print:hidden">{readinessText}</p>
	{#if revoked}
		<p role="alert">Sesi kasir berubah. Muat ulang sebelum mencatat penjualan.</p>
	{:else}
		<p>{data.user.username} berhasil masuk untuk cabang {data.user.branch} dengan HP terdaftar.</p>
		{#if data.user.shiftStatus.state === 'open'}
			<p class="mt-4 font-bold">
				Kios sudah buka · Modal awal Rp{data.user.shiftStatus.openingCash.toLocaleString('id-ID')}
			</p>
			{#if products.length}
				<form
					method="POST"
					action="?/sale"
					onsubmit={saveSale}
					class="my-4 grid gap-2 print:hidden"
				>
					<input
						type="hidden"
						name="id"
						value={form && 'saleId' in form && typeof form.saleId === 'string'
							? form.saleId
							: data.operationId}
					/>
					<input type="hidden" name="shiftId" value={data.user.shiftStatus.id} />
					{#each cart as line, index (line.key)}
						{@const product = products.find((item) => item.id === line.productId)}
						<input type="hidden" name="unitPrice" value={linePrice(line)} />
						<label
							>Produk {index + 1}
							<select
								name="productId"
								bind:value={line.productId}
								onchange={(event) => {
									if (event.currentTarget.value && !draftCatalog) {
										// A background refresh must not silently reprice a payment in progress.
										draftCatalog = {
											products: data.user.products,
											expiresAt: data.user.catalogExpiresAt
										};
									}
									line.portion = 'reguler';
									line.addOnIds = [];
								}}
								required
							>
								<option value="">Pilih produk</option>
								{#each products as item (item.id)}
									<option value={item.id}>{item.nama} · {rupiah(item.harga)}</option>
								{/each}
							</select>
						</label>
						<label
							>Porsi
							<select name="portion" bind:value={line.portion}>
								<option value="reguler">Reguler</option>
								{#if product?.hargaJumbo}<option value="jumbo"
										>Jumbo · {rupiah(product.hargaJumbo)}</option
									>{/if}
							</select>
						</label>
						{#each product?.addOns ?? [] as extra (extra.id)}
							<label
								><input
									type="checkbox"
									name={'extra-' + index}
									value={extra.id}
									bind:group={line.addOnIds}
								/>
								{extra.nama} · {rupiah(extra.harga)}</label
							>
						{/each}
						<label
							>Jumlah <input
								name="qty"
								type="number"
								min="1"
								max="99"
								bind:value={line.qty}
								required
							/></label
						>
						{#if cart.length > 1}<button
								type="button"
								onclick={() => (cart = cart.filter((other) => other.key !== line.key))}
								>Hapus produk {index + 1}</button
							>{/if}
					{/each}
					<button
						type="button"
						disabled={cart.length >= 20}
						onclick={() => cart.push(newLine(nextLine++))}>Tambah produk</button
					>
					<p>Total: {rupiah(cartTotal)}</p>
					<label
						>Pembayaran
						<select name="payment" bind:value={payment}>
							<option value="tunai">Tunai</option>
							<option value="qris">QRIS</option>
						</select>
					</label>
					{#if payment === 'tunai'}
						<label
							>Uang diterima (Rp) <input
								name="cash"
								type="number"
								min="0"
								step="1"
								required
							/></label
						>
					{:else}
						<label
							><input type="checkbox" name="qrisConfirmed" value="yes" required /> Dana sudah saya periksa
							di aplikasi pembayaran.</label
						>
					{/if}
					<button
						type="submit"
						class="btn-brand-primary"
						disabled={!hydrated || !cartReady || savingSale || Boolean(saleBlock)}
						>Catat Pembayaran</button
					>
				</form>
			{:else}
				<p>Katalog kios belum tersedia atau kedaluwarsa.</p>
			{/if}
			<form
				method="POST"
				action="/operasional?/close"
				onsubmit={guardShiftForm}
				class="my-4 grid gap-2 print:hidden"
			>
				<input type="hidden" name="id" value={data.user.shiftStatus.id} />
				<label
					><input type="checkbox" name="confirm" value="yes" required /> Saya ingin menutup shift untuk
					cabang ini.</label
				>
				{#if data.user.pinRequired}<label
						>PIN toko <input
							type="password"
							name="pin"
							inputmode="numeric"
							pattern={'[0-9]{4}'}
							maxlength="4"
							autocomplete="off"
							required
						/></label
					>{/if}
				<button type="submit" class="btn-brand-primary" disabled={!canChangeShift}
					>Tutup Toko</button
				>
			</form>
		{:else if data.user.shiftStatus.state === 'uninitialized'}
			<p class="mt-4">Cabang belum dialihkan ke mode operasional.</p>
		{:else if data.user.shiftStatus.state === 'policy-blocked'}
			<p class="mt-4">Izin buka toko belum terverifikasi.</p>
		{:else if data.user.shiftStatus.state === 'unknown'}
			<p class="mt-4">Status kios belum diketahui.</p>
		{:else}
			<form
				method="POST"
				action="/operasional?/open"
				onsubmit={guardShiftForm}
				class="my-4 grid gap-2"
			>
				<input type="hidden" name="id" value={data.operationId} />
				<label
					>Modal awal (Rp) <input
						required
						inputmode="numeric"
						pattern="[0-9]+"
						name="openingCash"
						autocomplete="off"
					/></label
				>
				{#if data.user.pinRequired}<label
						>PIN toko <input
							type="password"
							name="pin"
							inputmode="numeric"
							pattern={'[0-9]{4}'}
							maxlength="4"
							autocomplete="off"
							required
						/></label
					>{/if}
				<button class="btn-brand-primary" type="submit" disabled={!canChangeShift}>Buka Toko</button
				>
			</form>
		{/if}
		<p role="status" class="print:hidden">{saleStatus || form?.message || ''}</p>
		{#if queued.length > 0}
			<section aria-label="Penjualan di HP" class="my-4 print:hidden">
				<p>{queued.filter((item) => !item.review).length} penjualan menunggu dikirim</p>
				{#each queued.filter((item) => item.review) as entry (entry.sale.id)}
					<p>Perlu diperiksa · {entry.sale.id.slice(0, 8)}: {entry.review}</p>
				{/each}
			</section>
		{/if}
		{#if receipt}
			<section aria-label="Struk kios" class="my-4 border p-4">
				<h2 class="font-bold">Struk ZatiarasPOS · {data.user.branch}</h2>
				<p>Nomor pesanan: {confirmed?.orderNumber ?? form?.orderNumber}</p>
				<p>ID: {confirmed?.receiptId ?? form?.receiptId}</p>
				<p>{receipt.committed_at}</p>
				<ul>
					{#each receipt.items as item}
						<li>{item.jumlah} × {item.nama} · {rupiah(item.nominal)}</li>
					{/each}
				</ul>
				<p>Total: {rupiah(receipt.total_amount)}</p>
				<p>Pembayaran: {receipt.metode_bayar === 'tunai' ? 'Tunai' : 'QRIS (dicatat kasir)'}</p>
				{#if receipt.metode_bayar === 'tunai' && receipt.change !== null}
					<p>Kembalian: {rupiah(receipt.change)}</p>
				{/if}
				<button type="button" class="btn-brand-primary print:hidden" onclick={() => window.print()}
					>Cetak Struk</button
				>
			</section>
		{/if}
		<a href={atPos ? '/pos' : '/operasional'} data-sveltekit-reload class="underline"
			>Perbarui status toko</a
		>
		<button type="button" class="btn-brand-primary mt-4" disabled={busy} onclick={logout}
			>Keluar</button
		>
		<p role="status">{message}</p>
	{/if}
</main>
