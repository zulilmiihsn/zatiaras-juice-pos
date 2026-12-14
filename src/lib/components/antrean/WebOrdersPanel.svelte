<script lang="ts">
	import { onMount } from 'svelte';
	import Globe from '@lucide/svelte/icons/globe';
	import { subscribeToRealtimeTable } from '$lib/realtime/durableObjectClient';
	import {
		actOnWebOrder,
		fetchWebOrders,
		type WebItem,
		type WebOrder
	} from '$lib/services/webOrderService';
	import { formatRupiah } from '$lib/utils/currency';

	/** Dipanggil setelah Terima berhasil agar daftar Diproses memuat kartu barunya. */
	let {
		active,
		onAccepted,
		onCount
	}: {
		active: boolean;
		onAccepted: () => void;
		onCount: (count: number) => void;
	} = $props();

	const POLL_MS = 15000;
	const LEVEL: Record<string, string> = { NORMAL: 'normal', LESS: 'sedikit', NONE: 'tanpa' };

	let enabled = $state(false);
	let unavailable = $state(false);
	let orders = $state<WebOrder[]>([]);
	let busyId = $state<string | null>(null);
	let message = $state<string | null>(null);
	let read: AbortController | null = null;
	let dirty = false;
	let disposed = false;
	let refreshTimer: ReturnType<typeof setTimeout> | undefined;

	function display(next: WebOrder[]) {
		if (next.some((row) => !orders.some((prior) => prior.id === row.id))) beep();
		orders = next;
		onCount(next.length);
	}

	function beep() {
		try {
			const ctx = new AudioContext();
			const osc = ctx.createOscillator();
			osc.frequency.value = 880;
			osc.connect(ctx.destination);
			osc.start();
			osc.stop(ctx.currentTime + 0.25);
			osc.onended = () => void ctx.close();
		} catch (error) {
			console.warn('[antrean-web] bunyi pemberitahuan tidak tersedia', error);
		}
	}

	// Coalesce connection, focus and WebSocket events; retain an invalidation during a read.
	export function refresh() {
		if (disposed || document.hidden || !navigator.onLine) return;
		dirty = true;
		if (read || busyId || refreshTimer) return;
		refreshTimer = setTimeout(() => {
			refreshTimer = undefined;
			void load();
		}, 100);
	}

	async function load() {
		if (disposed || document.hidden || !navigator.onLine || busyId || read) return;
		dirty = false;
		const controller = new AbortController();
		read = controller;
		const timeout = setTimeout(() => controller.abort(), 10000);
		try {
			const data = await fetchWebOrders(controller.signal);
			if (read !== controller) return;
			if (!data) {
				unavailable = true;
				return;
			}
			enabled = data.enabled;
			unavailable = data.unavailable;
			if (!unavailable) display(enabled ? data.orders : []);
		} catch (error) {
			if (read !== controller) return;
			console.warn('[antrean-web] gagal memuat pesanan web', error);
			unavailable = true;
		} finally {
			clearTimeout(timeout);
			if (read === controller) {
				read = null;
				if (dirty) refresh();
			}
		}
	}

	async function act(order: WebOrder, action: 'terima' | 'tolak') {
		if (busyId) return;
		read?.abort();
		read = null;
		busyId = order.id;
		message = null;
		try {
			const result = await actOnWebOrder(order.id, action);
			if (!result.ok) {
				message = result.message;
				return;
			}
			if (disposed) return;
			display(orders.filter((candidate) => candidate.id !== order.id));
			if (action === 'terima') onAccepted();
		} catch (error) {
			console.warn('[antrean-web] aksi gagal', error);
			message = 'Tidak bisa menghubungi server. Coba lagi.';
		} finally {
			busyId = null;
			refresh();
		}
	}

	function describe(item: WebItem): string {
		const options = [
			item.size === 'JUMBO' ? 'Jumbo' : null,
			item.sweet && item.sweet !== 'NORMAL' ? `gula ${LEVEL[item.sweet] ?? item.sweet}` : null,
			item.ice && item.ice !== 'NORMAL' ? `es ${LEVEL[item.ice] ?? item.ice}` : null
		].filter(Boolean);
		return `${item.qty}× ${item.name ?? item.menuItemId}${options.length ? ` (${options.join(', ')})` : ''}`;
	}

	onMount(() => {
		onCount(0);
		const unsubscribe = subscribeToRealtimeTable('web_orders', refresh);
		const timer = window.setInterval(refresh, POLL_MS);
		window.addEventListener('realtime-connected', refresh);
		window.addEventListener('online', refresh);
		window.addEventListener('focus', refresh);
		document.addEventListener('visibilitychange', refresh);
		refresh();
		return () => {
			disposed = true;
			read?.abort();
			read = null;
			clearTimeout(refreshTimer);
			window.clearInterval(timer);
			unsubscribe?.();
			window.removeEventListener('realtime-connected', refresh);
			window.removeEventListener('online', refresh);
			window.removeEventListener('focus', refresh);
			document.removeEventListener('visibilitychange', refresh);
		};
	});
</script>

{#if active && (enabled || unavailable)}
	<section class="mb-4 space-y-3" aria-label="Pesanan web menunggu kasir">
		<div class="flex items-center gap-2 px-1 text-sm font-extrabold text-pink-800">
			<Globe class="h-4 w-4" />
			Pesanan web menunggu kasir
			{#if orders.length > 0}
				<span class="rounded-full bg-pink-600 px-2 py-0.5 text-xs text-white">{orders.length}</span>
			{/if}
		</div>
		{#if unavailable}
			<p class="rounded-2xl bg-amber-50 px-4 py-3 text-xs font-medium text-amber-800">
				Pesanan web belum bisa dimuat. Daftar ini diperbarui otomatis; pesanan kasir tidak
				terganggu.
			</p>
		{/if}
		{#if message}
			<p class="rounded-2xl bg-rose-50 px-4 py-3 text-xs font-medium text-rose-700">{message}</p>
		{/if}
		{#each orders as order (order.id)}
			<article
				class="rounded-[24px] border-2 border-dashed border-pink-300 bg-pink-50/80 p-4 shadow-md md:p-5"
				data-testid="web-order-card"
			>
				<div class="flex items-start justify-between gap-3">
					<div class="min-w-0">
						<div class="text-xs font-bold text-pink-700">{order.id}</div>
						<div class="truncate text-base font-extrabold text-slate-900">{order.name}</div>
						{#if order.pickupNote}
							<div class="text-xs text-slate-500">Ambil: {order.pickupNote}</div>
						{/if}
					</div>
					<div class="shrink-0 text-right">
						<div class="text-[11px] font-bold text-slate-500">
							{order.state === 'PAID' ? 'Pembayaran terverifikasi' : 'Cocokkan dengan QRIS masuk'}
						</div>
						<div class="text-2xl font-extrabold text-pink-700 tabular-nums">
							{formatRupiah(order.payTotal)}
						</div>
					</div>
				</div>
				<ul class="mt-2 space-y-0.5 text-sm text-slate-700">
					{#each order.items as item, index (index)}
						<li>{describe(item)}</li>
					{/each}
				</ul>
				{#if order.note}
					<p class="mt-1 text-xs text-slate-500">Catatan: {order.note}</p>
				{/if}
				{#if order.state !== 'PAID'}
					<p class="mt-1 text-[11px] text-slate-500">
						Harga menu {formatRupiah(order.total)} + kode unik {order.uniqueCode}. Omzet tercatat
						sebesar harga menu.
					</p>
				{/if}
				<div class="mt-3 flex gap-2">
					{#if order.state !== 'PAID'}
						<button
							type="button"
							disabled={busyId !== null}
							onclick={() => act(order, 'tolak')}
							class="min-h-[44px] flex-1 cursor-pointer rounded-full border border-rose-200 bg-white px-4 text-sm font-bold text-rose-700 disabled:opacity-50"
						>
							Tolak
						</button>
					{/if}
					<button
						type="button"
						disabled={busyId !== null}
						onclick={() => act(order, 'terima')}
						class="min-h-[44px] flex-[2] cursor-pointer rounded-full bg-gradient-to-r from-emerald-600 to-emerald-500 px-4 text-sm font-bold text-white shadow-md disabled:opacity-50"
					>
						{busyId === order.id
							? 'Memproses'
							: order.state === 'PAID'
								? 'Terima pesanan'
								: 'Uang masuk, terima'}
					</button>
				</div>
			</article>
		{/each}
		{#if orders.length === 0 && !unavailable}
			<p class="px-1 text-xs text-slate-400">Belum ada pesanan web.</p>
		{/if}
	</section>
{/if}
