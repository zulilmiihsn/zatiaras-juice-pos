<script lang="ts">
	import { onMount } from 'svelte';
	import WifiOff from '@lucide/svelte/icons/wifi-off';
	import Clock3 from '@lucide/svelte/icons/clock-3';
	import { readKioskOfflineSession } from '$lib/auth/kioskOfflineSession';
	import { isKasirRole } from '$lib/utils/roles';
	import { readKioskSales } from '$lib/services/kioskSaleOutbox';
	import {
		readOfflineSummary,
		readOfflineSummaryScope,
		summarizePendingSales,
		type OfflineSummaryPage
	} from '$lib/services/offlineSummary';
	import { securitySettings } from '$lib/stores/securitySettings.svelte';
	import { WITA_TIME_ZONE } from '$lib/utils/dateTime';
	import { formatRupiah } from '$lib/utils/currency';

	let { view }: { view: OfflineSummaryPage } = $props();
	let snapshot = $state<ReturnType<typeof readOfflineSummary>>(null);
	let pending = $state<ReturnType<typeof summarizePendingSales> | null>(null);
	let loading = $state(true);
	let online = $state(false);
	let generation = 0;
	let expiryTimer: ReturnType<typeof setTimeout> | undefined;
	const dashboard = $derived(view === 'beranda');
	const lockedForCashier = $derived(
		securitySettings.value?.pinConfigured === true &&
			securitySettings.value.lockedPages?.some(
				(page) => page === view || (dashboard && page === 'home')
			)
	);
	const title = $derived(dashboard ? 'Beranda' : 'Laporan');
	const dates = new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeZone: WITA_TIME_ZONE });
	const timestamp = new Intl.DateTimeFormat('id-ID', {
		dateStyle: 'medium',
		timeStyle: 'short',
		timeZone: WITA_TIME_ZONE
	});
	const dateLabel = (date: string) => dates.format(new Date(`${date}T00:00:00Z`));

	async function refresh() {
		const request = ++generation;
		online = navigator.onLine;
		const scope = readOfflineSummaryScope();
		const denied = isKasirRole(scope?.role) && lockedForCashier;
		const saved = scope && !denied ? readOfflineSummary(view, scope) : null;
		if (
			snapshot?.scope.revision !== saved?.scope.revision ||
			snapshot?.savedAt !== saved?.savedAt ||
			!saved
		)
			pending = null;
		snapshot = saved;
		loading = false;
		clearTimeout(expiryTimer);
		if (!scope || !saved) return;
		expiryTimer = setTimeout(() => void refresh(), Math.max(0, saved.expiresAt - Date.now()));
		const kiosk = dashboard ? readKioskOfflineSession() : null;
		const shift =
			kiosk?.branch === scope.branch &&
			kiosk.userId === scope.userId &&
			kiosk.shiftStatus.state === 'open'
				? kiosk.shiftStatus.id
				: undefined;
		if (dashboard && !shift) {
			pending = null;
			return;
		}
		try {
			const rows = await readKioskSales(scope);
			const current = readOfflineSummaryScope();
			if (
				request !== generation ||
				!current ||
				!readOfflineSummary(view, current) ||
				current.revision !== scope.revision ||
				current.branch !== scope.branch ||
				current.userId !== scope.userId ||
				current.role !== scope.role
			)
				return;
			pending = summarizePendingSales(rows, saved, shift);
		} catch {
			if (request === generation) pending = null;
		}
	}

	onMount(() => {
		const refreshView = () => void refresh();
		const events = [
			'online',
			'offline',
			'storage',
			'focus',
			'pageshow',
			'auth-session-refreshed',
			'kiosk-outbox-changed',
			'kiosk-outbox-observed'
		];
		for (const event of events) window.addEventListener(event, refreshView);
		const interval = setInterval(refreshView, 15_000);
		refreshView();
		return () => {
			generation++;
			clearInterval(interval);
			clearTimeout(expiryTimer);
			for (const event of events) window.removeEventListener(event, refreshView);
		};
	});
</script>

<main
	aria-label={`${title} offline`}
	class="mx-auto min-h-dvh w-full max-w-xl px-4 pt-7 pb-28 sm:px-6 sm:pt-10"
>
	<header class="mb-5">
		<p
			class="mb-2 inline-flex items-center gap-1.5 rounded-full bg-slate-200/80 px-3 py-1 text-xs font-semibold text-slate-700"
		>
			<WifiOff class="size-3.5" aria-hidden="true" /> Salinan offline
		</p>
		<h1 class="text-2xl font-bold tracking-tight text-slate-950">{title}</h1>
	</header>

	{#if loading}
		<p role="status" class="text-sm text-slate-600">Memeriksa data terakhir…</p>
	{:else if snapshot && !(isKasirRole(snapshot.scope.role) && lockedForCashier)}
		<section
			aria-label="Data terakhir saat online"
			class="overflow-hidden rounded-3xl border border-slate-200 bg-white shadow-sm"
		>
			<div class="flex items-start gap-3 border-b border-slate-100 bg-slate-50 px-4 py-4 sm:px-5">
				<Clock3 class="mt-0.5 size-5 shrink-0 text-slate-600" aria-hidden="true" />
				<div>
					<h2 class="text-sm font-bold text-slate-950">Data terakhir saat online</h2>
					<p class="mt-1 text-xs leading-5 text-slate-600">
						Cabang <span class="capitalize">{snapshot.scope.branch}</span> · {timestamp.format(
							snapshot.savedAt
						)} WITA
					</p>
				</div>
			</div>
			<div class="px-4 py-4 sm:px-5">
				<p class="mb-4 text-xs leading-5 font-semibold text-slate-600">
					Periode {dateLabel(snapshot.startDate)}{snapshot.endDate !== snapshot.startDate
						? ` – ${dateLabel(snapshot.endDate)}`
						: ''}
				</p>
				<dl class="grid grid-cols-2 gap-x-4 gap-y-3">
					<div>
						<dt class="text-xs font-medium text-slate-600">
							{dashboard ? 'Penjualan tercatat' : 'Pendapatan tercatat'}
						</dt>
						<dd class="mt-1 text-lg font-bold break-words text-slate-950">
							Rp {formatRupiah(snapshot.income)}
						</dd>
					</div>
					{#if snapshot.expenses !== undefined}
						<div>
							<dt class="text-xs font-medium text-slate-600">Pengeluaran tercatat</dt>
							<dd class="mt-1 text-lg font-bold break-words text-slate-950">
								Rp {formatRupiah(snapshot.expenses)}
							</dd>
						</div>
					{:else if snapshot.transactions !== undefined}
						<div>
							<dt class="text-xs font-medium text-slate-600">Transaksi tercatat</dt>
							<dd class="mt-1 text-lg font-bold text-slate-950">{snapshot.transactions}</dd>
						</div>
					{/if}
				</dl>
			</div>
		</section>
		{#if pending && (pending.count || pending.reviewCount)}
			<section
				aria-label="Transaksi di perangkat ini"
				class="mt-3 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-4 text-amber-950 sm:px-5"
			>
				{#if pending.count}
					<h2 class="text-sm font-bold">Transaksi tersimpan di HP ini</h2>
					<p class="mt-1 text-sm">
						{pending.count} transaksi · <strong>Rp {formatRupiah(pending.amount)}</strong>
					</p>
					<p class="mt-1 text-xs leading-5 text-amber-900">
						Belum terkonfirmasi di perangkat. Perangkat lain tidak dihitung.
					</p>
					{#if pending.estimate !== null}
						<dl class="mt-3 border-t border-amber-200 pt-2">
							<dt class="text-xs font-medium">Perkiraan sementara · bukan laporan resmi</dt>
							<dd class="mt-1 text-lg font-bold">Rp {formatRupiah(pending.estimate)}</dd>
						</dl>
					{/if}
				{/if}
				{#if pending.reviewCount}
					<p class="text-sm font-semibold {pending.count ? 'mt-3' : ''}">
						{pending.reviewCount} transaksi perlu diperiksa di Kasir.
					</p>
				{/if}
			</section>
		{/if}
	{:else}
		<section class="rounded-2xl border border-slate-200 bg-white px-4 py-5 shadow-sm">
			<h2 class="text-sm font-bold text-slate-950">Data belum tersedia offline</h2>
			<p class="mt-1 text-sm leading-6 text-slate-600">
				Buka {title} saat online untuk memuat ringkasan. Halaman yang dikunci PIN tetap perlu internet.
			</p>
		</section>
	{/if}

	<nav aria-label="Halaman yang bisa dibuka offline" class="mt-5 flex flex-wrap gap-2">
		<a
			href="/pos"
			data-sveltekit-reload
			class="inline-flex min-h-11 items-center rounded-xl bg-pink-700 px-4 text-sm font-bold text-white"
			>Buka Kasir</a
		>
		<a
			href={dashboard ? '/laporan' : '/'}
			data-sveltekit-reload
			class="inline-flex min-h-11 items-center rounded-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-800"
			>{dashboard ? 'Laporan' : 'Beranda'}</a
		>
		{#if online}
			<a
				href={dashboard ? '/' : '/laporan'}
				data-sveltekit-reload
				class="inline-flex min-h-11 items-center rounded-xl border border-slate-200 bg-white px-4 text-sm font-semibold text-slate-800"
				>Muat data terbaru</a
			>
		{/if}
	</nav>
</main>
