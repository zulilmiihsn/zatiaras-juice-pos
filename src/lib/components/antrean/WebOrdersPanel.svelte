<script lang="ts">
	import Globe from '@lucide/svelte/icons/globe';
	import { webOrders } from '$lib/stores/webOrders.svelte';
	import type { WebItem, WebOrder } from '$lib/services/webOrderService';
	import { formatRupiah } from '$lib/utils/currency';
	let { active, onAccepted }: { active: boolean; onAccepted: () => void } = $props();
	const queue = $derived(webOrders.current);
	const orders = $derived(queue?.orders ?? []);
	const busyId = $derived(queue?.busyId ?? null);
	const message = $derived(queue?.message);
	const unavailable = $derived(queue?.unavailable);
	const LEVEL: Record<string, string> = { NORMAL: 'normal', LESS: 'sedikit', NONE: 'tanpa' };
	const pickupDate = new Intl.DateTimeFormat('id-ID', {
		dateStyle: 'long',
		timeStyle: 'short',
		timeZone: 'Asia/Makassar'
	});

	function describe(item: WebItem): string {
		const options = [
			item.size === 'JUMBO' ? 'Jumbo' : null,
			item.sweet && item.sweet !== 'NORMAL' ? `gula ${LEVEL[item.sweet] ?? item.sweet}` : null,
			item.ice && item.ice !== 'NORMAL' ? `es ${LEVEL[item.ice] ?? item.ice}` : null
		].filter(Boolean);
		return `${item.qty}× ${item.name ?? item.menuItemId}${options.length ? ` (${options.join(', ')})` : ''}`;
	}

	function accept(order: WebOrder) {
		if (order.channel !== 'KIOSK') {
			void queue?.act(order, 'terima', onAccepted);
			return;
		}
		const verified = window.confirm(
			`Pelanggan sudah di depan kasir dan menunjukkan kode ${order.id}? Cocokkan pembayaran ${formatRupiah(order.payTotal)} dengan mutasi QRIS outlet. Pastikan nomor referensinya belum dipakai untuk pesanan lain.`
		);
		if (verified) void queue?.act(order, 'terima', onAccepted, order.payTotal);
	}
</script>

{#if active && ((queue?.enabled && orders.length > 0) || unavailable || message)}
	<section class="mb-4 space-y-3" aria-label="Pesanan web menunggu kasir">
		{#if unavailable}
			<p class="rounded-2xl bg-amber-50 px-4 py-3 text-xs font-medium text-amber-800">
				Pesanan web belum bisa dimuat. Daftar ini diperbarui otomatis; pesanan kasir tidak
				terganggu.
			</p>
		{/if}
		{#if message}
			<p role="alert" class="rounded-2xl bg-rose-50 px-4 py-3 text-xs font-medium text-rose-700">
				{message}
			</p>
		{/if}
		{#each orders as order (order.id)}
			{@const pendingApproval = order.state === 'PENDING_APPROVAL'}
			<article
				class="rounded-[24px] border border-pink-200 bg-white p-4 shadow-xs md:p-5"
				data-testid="web-order-card"
			>
				<div class="flex flex-wrap items-start justify-between gap-3">
					<div class="min-w-0">
						<div class="flex items-center gap-1.5 text-xs font-bold text-pink-700">
							<Globe class="h-3.5 w-3.5" aria-hidden="true" />
							{order.id}
						</div>
						<div class="truncate text-base font-extrabold text-slate-900">{order.name}</div>
						{#if order.channel === 'KIOSK'}
							<div class="text-xs font-semibold text-pink-700">Di outlet</div>
						{:else if order.group}
							<div class="text-xs font-semibold text-pink-700">Pesanan grup</div>
							<div class="text-xs text-slate-600">
								Ambil: <time datetime={new Date(order.group.pickupAt).toISOString()}
									>{order.pickupNote ?? `${pickupDate.format(order.group.pickupAt)} WITA`}</time
								>
							</div>
							<div class="text-xs text-slate-600">WhatsApp: {order.group.whatsapp}</div>
						{:else if order.pickupNote}
							<div class="text-xs text-slate-500">Ambil: {order.pickupNote}</div>
						{/if}
					</div>
					<div class="shrink-0 text-right">
						<div class="text-[11px] font-bold text-slate-500">
							{#if pendingApproval}
								{order.group?.retryPayment ? 'QRIS belum tersedia' : 'Menunggu persetujuan'}
							{:else}
								{order.state === 'PAID' ? 'Pembayaran terverifikasi' : 'Cocokkan dengan QRIS masuk'}
							{/if}
						</div>
						<div class="text-2xl font-extrabold text-pink-700 tabular-nums">
							{formatRupiah(order.payTotal)}
						</div>
					</div>
				</div>
				<ul class="mt-2 space-y-0.5 text-sm text-slate-700">
					{#each order.items as item, index (index)}
						<li class="wrap-anywhere">
							{describe(item)}
							{#if item.addOns?.length}
								<div class="pl-3 text-xs font-semibold">
									+ {item.addOns.map((extra) => extra.name).join(', ')}
								</div>
							{/if}
							{#if item.note}
								<div class="pl-3 text-xs text-pink-900">Catatan minuman: {item.note}</div>
							{/if}
						</li>
					{/each}
				</ul>
				{#if order.note}
					<p class="mt-1 text-xs text-slate-500">Catatan: {order.note}</p>
				{/if}
				{#if order.channel === 'KIOSK'}
					<p class="mt-2 text-xs text-slate-700">
						Terima saat pelanggan hadir. Cocokkan kode pesanan dan bukti bayar dengan mutasi QRIS
						outlet.
					</p>
				{:else if order.state === 'AWAITING_CASHIER'}
					<p class="mt-1 text-[11px] text-slate-500">
						Harga menu {formatRupiah(order.total)} + kode unik {order.uniqueCode}. Omzet tercatat
						sebesar harga menu.
					</p>
				{/if}
				<div class="mt-3 flex gap-2">
					{#if pendingApproval}
						{#if !order.group?.retryPayment}
							<button
								type="button"
								disabled={busyId !== null}
								onclick={() => queue?.act(order, 'REJECTED')}
								class="min-h-[44px] flex-1 cursor-pointer rounded-full border border-rose-200 bg-white px-3 text-sm font-bold text-rose-700 transition active:scale-[0.98] disabled:opacity-50"
							>
								Tolak permintaan
							</button>
						{/if}
						<button
							type="button"
							disabled={busyId !== null}
							onclick={() => queue?.act(order, 'APPROVED')}
							class="min-h-[44px] flex-[2] cursor-pointer rounded-full bg-pink-700 px-3 text-sm font-bold text-white transition active:scale-[0.98] disabled:opacity-50"
						>
							{busyId === order.id
								? 'Memproses'
								: order.group?.retryPayment
									? 'Coba lagi'
									: 'Setujui pesanan'}
						</button>
					{:else}
						{#if order.state === 'AWAITING_CASHIER'}
							<button
								type="button"
								disabled={busyId !== null}
								onclick={() => queue?.act(order, 'tolak', onAccepted)}
								class="min-h-[44px] flex-1 cursor-pointer rounded-full border border-rose-200 bg-white px-4 text-sm font-bold text-rose-700 disabled:opacity-50"
							>
								Tolak
							</button>
						{/if}
						<button
							type="button"
							disabled={busyId !== null}
							onclick={() => accept(order)}
							class="min-h-[44px] flex-[2] cursor-pointer rounded-full bg-gradient-to-r from-emerald-600 to-emerald-500 px-4 text-sm font-bold text-white shadow-md transition active:scale-[0.98] disabled:opacity-50"
						>
							{busyId === order.id
								? 'Memproses'
								: order.state === 'PAID'
									? 'Terima pesanan'
									: order.channel === 'KIOSK'
										? 'Cek QRIS dan terima'
										: 'Uang masuk, terima'}
						</button>
					{/if}
				</div>
			</article>
		{/each}
	</section>
{/if}
