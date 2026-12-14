<script lang="ts">
	import { onMount } from 'svelte';
	import AppModal from '$lib/components/shared/AppModal.svelte';
	import OrderItemsList from './OrderItemsList.svelte';
	import { getOfflineSessionRevision } from '$lib/auth/offlineSession';
	import type { KioskPosSession } from '$lib/services/kioskPosSession';
	import {
		productionOverlay,
		deviceProductionPage,
		productionEvents
	} from '$lib/services/productionClient';
	import { syncProductionIntents } from '$lib/services/orderQueueSync';
	import { coordinatorCard } from '$lib/utils/productionOrders';
	import {
		loadStatusIntents,
		saveStatusIntent,
		mergeQueueWithLocal,
		type UiOrder
	} from '$lib/utils/orderQueueLocal';
	import { realtimeManager } from '$lib/realtime/realtimeManager';
	import { formatNomorHarian } from '$lib/utils/orderNumber';

	let { session }: { session: KioskPosSession } = $props();
	let open = $state(false);
	let busy = $state(false);
	let message = $state('');
	let cards = $state.raw<UiOrder[]>([]);
	let remote: UiOrder[] = [];
	let before = $state<number | null>(null);
	let gen = 0;
	const revision = getOfflineSessionRevision();
	const current = () =>
		revision !== null &&
		getOfflineSessionRevision() === revision &&
		localStorage.getItem('selectedBranch') === session.branch &&
		session.expiresAt > Date.now();

	async function refresh(older = false) {
		if (!open) return;
		const mine = ++gen;
		if (!current()) {
			cards = [];
			message = 'Masuk kembali untuk melihat antrean.';
			return;
		}
		busy = true;
		message = '';
		try {
			if (navigator.onLine) {
				const page = await deviceProductionPage(session, older ? before : null).catch(() => null);
				if (mine !== gen || !current()) return;
				if (page) {
					remote = [...(older ? remote : []), ...page.orders.map(coordinatorCard)];
					before = page.before;
				} else message = 'Koordinator belum dapat diperiksa. Cocokkan dengan HP kasir lain.';
			} else message = 'Offline. Periksa juga pesanan di HP lain.';
			const overlay = await productionOverlay(
				session,
				await loadStatusIntents(session.branch),
				remote
			);
			if (mine !== gen || !current()) return;
			cards = mergeQueueWithLocal(
				[],
				[],
				overlay.intents.filter((i) => i.card?.production),
				session.branch,
				session.userId,
				overlay.cards
			);
		} catch {
			message = 'Pesanan di HP belum dapat dibaca. Jangan hapus data aplikasi.';
		} finally {
			if (mine === gen) busy = false;
		}
	}

	async function finish(card: UiOrder) {
		if (busy || !current()) return;
		busy = true;
		try {
			await saveStatusIntent({
				branch: session.branch,
				userId: session.userId,
				idempotency_key: card.idempotency_key,
				expected_revision: 0,
				target: 'done',
				card
			});
			window.dispatchEvent(new Event('production-changed'));
			await syncProductionIntents(session, current);
			await refresh();
		} catch {
			message = 'Status belum terkonfirmasi. Periksa lagi sebelum meracik.';
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		const reload = () => void refresh();
		const events = [...productionEvents, 'online', 'offline', 'antrean-synced', 'antrean-conflict'];
		for (const event of events) window.addEventListener(event, reload);
		// Kiosk-only sessions do not have a web socket. Recheck on return without polling.
		const onVisible = () => {
			if (!session.pairedWebSession && document.visibilityState === 'visible') reload();
		};
		document.addEventListener('visibilitychange', onVisible);
		const unsubscribe = session.pairedWebSession
			? realtimeManager.subscribe('kiosk_production', reload)
			: undefined;
		return () => {
			gen++;
			unsubscribe?.();
			document.removeEventListener('visibilitychange', onVisible);
			for (const event of events) window.removeEventListener(event, reload);
		};
	});
</script>

<button
	type="button"
	class="h-11 shrink-0 rounded-full bg-white px-3 text-sm font-bold text-pink-700 shadow-sm"
	aria-label="Pesanan untuk diracik"
	onclick={() => {
		open = true;
		void refresh();
	}}>Racik</button
>
<AppModal
	{open}
	label="Pesanan untuk diracik"
	size="sm"
	align="center"
	panelClass="bg-white"
	onClose={() => {
		open = false;
		gen++;
	}}
>
	<div class="max-h-[80dvh] overflow-y-auto p-4 text-slate-900">
		<div class="flex items-center justify-between gap-3">
			<h2 class="text-lg font-extrabold">Pesanan untuk diracik</h2>
			<button
				class="min-h-11 px-2 font-bold text-pink-700"
				type="button"
				onclick={() => {
					open = false;
					gen++;
				}}>Tutup</button
			>
		</div>
		<p class="mb-3 text-sm text-slate-600">
			Hanya pesanan di HP ini dan koordinator yang belum masuk daftar pusat.
			{#if session.pairedWebSession}
				Cek juga tab Diproses di Antrean.
			{:else}
				Ketuk Perbarui untuk memeriksa pesanan dari HP lain sebelum meracik.
			{/if}
		</p>
		{#if message}<p class="mb-3 rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
				{message}
			</p>{/if}
		{#each cards as card (card.idempotency_key)}
			<article class="mb-3 rounded-2xl border border-slate-200 p-3">
				<p class="font-bold">
					{card.nomor_harian ? formatNomorHarian(card.nomor_harian) : 'Di HP ini'} · {card.nama_pelanggan ||
						'Tanpa nama'}
				</p>
				<p class="text-sm text-slate-600">
					{card.production === 'device' ? 'Belum terkirim' : 'Koordinator · menunggu D1'}
				</p>
				<OrderItemsList items={card.items} />
				{#if card.preparation_state === 'done'}
					<p class="mt-2 text-sm font-bold text-emerald-700">
						{card.unsynced ? 'Selesai di HP ini · menunggu sinkronisasi' : 'Selesai'}
					</p>
				{:else}
					<button
						type="button"
						class="mt-3 min-h-11 w-full rounded-full bg-emerald-700 px-4 font-bold text-white"
						disabled={busy}
						onclick={() => finish(card)}>Tandai selesai</button
					>
				{/if}
			</article>
		{:else}
			{#if !busy}
				<p class="py-4 text-sm">Tidak ada pesanan lokal yang terlihat.</p>{/if}
		{/each}
		{#if before}<button
				type="button"
				disabled={busy}
				class="min-h-11 px-3 font-semibold text-pink-700"
				onclick={() => refresh(true)}>Muat sebelumnya</button
			>{/if}
		<button
			type="button"
			class="min-h-11 px-3 font-semibold text-pink-700"
			disabled={busy}
			onclick={() => refresh()}>{busy ? 'Memeriksa…' : 'Perbarui'}</button
		>
	</div>
</AppModal>
