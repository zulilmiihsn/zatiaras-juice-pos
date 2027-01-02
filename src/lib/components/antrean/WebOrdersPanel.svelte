<script lang="ts">
	import Globe from '@lucide/svelte/icons/globe';
	import OrderContact from './OrderContact.svelte';
	import { webOrders } from '$lib/stores/webOrders.svelte';
	import type { WebItem, WebOrder } from '$lib/services/webOrderService';
	import { formatRupiah } from '$lib/utils/currency';
	let { active, onAccepted }: { active: boolean; onAccepted: () => void } = $props();
	const queue = $derived(webOrders.current);
	const orders = $derived(queue?.orders ?? []);
	const busyId = $derived(queue?.busyId ?? null);
	const message = $derived(queue?.message);
	const unavailable = $derived(queue?.unavailable);
	const pickupDate = new Intl.DateTimeFormat('id-ID', {
		dateStyle: 'long',
		timeStyle: 'short',
		timeZone: 'Asia/Makassar'
	});

	function options(item: WebItem): string {
		return [
			item.sweet === 'NONE' ? 'Tanpa gula' : item.sweet === 'LESS' ? 'Gula sedikit' : null,
			item.ice === 'NONE' ? 'Tanpa es' : item.ice === 'LESS' ? 'Es sedikit' : null,
			...(item.addOns ?? []).map((extra) => '+ ' + extra.name)
		]
			.filter(Boolean)
			.join(' · ');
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
			{const pendingApproval = $derived(order.state === 'PENDING_APPROVAL')}
			{const phone = $derived(order.group?.whatsapp ?? order.whatsapp)}
			<article
				class="rounded-[22px] border border-pink-100 bg-white p-4 wrap-anywhere text-slate-900 shadow-xs md:p-5"
				data-testid="web-order-card"
			>
				<div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs font-bold">
					<span class="inline-flex items-center gap-1.5 text-pink-700">
						<Globe class="size-3.5" aria-hidden="true" />{order.id}
					</span>
					{#if order.channel === 'KIOSK'}
						<span class="text-slate-600">Di outlet</span>
					{:else if order.group}
						<span class="text-slate-600">Pesanan grup</span>
					{:else if order.pickupNote}
						<span class="text-slate-600">Ambil {order.pickupNote}</span>
					{/if}
				</div>
				<h3 class="mt-1 text-xl leading-tight font-extrabold">{order.name}</h3>
				{#if order.group}
					<p class="mt-1 text-sm text-slate-600">
						Ambil <time datetime={new Date(order.group.pickupAt).toISOString()}
							>{order.pickupNote ?? `${pickupDate.format(order.group.pickupAt)} WITA`}</time
						>
					</p>
				{/if}
				{#if phone && order.channel !== 'KIOSK'}
					<OrderContact orderId={order.id} {phone} />
				{/if}
				<ul class="my-3 space-y-2.5 border-y border-slate-100 py-3">
					{#each order.items as item, index (index)}
						{const extras = $derived(options(item))}
						<li class="flex items-start gap-3">
							<span
								class="min-w-8 shrink-0 rounded-lg bg-pink-50 px-1.5 py-1 text-center text-sm leading-5 font-extrabold text-pink-700 tabular-nums"
								>{item.qty}×</span
							>
							<div class="min-w-0">
								<div class="text-[15px] leading-5 font-bold">
									{item.name ?? item.menuItemId}{item.size === 'JUMBO' ? ' · Jumbo' : ''}
								</div>
								{#if extras}<div class="mt-0.5 text-[13px] leading-5 text-slate-600">
										{extras}
									</div>{/if}
								{#if item.note}<div class="text-[13px] text-pink-900">
										Catatan minuman: {item.note}
									</div>{/if}
							</div>
						</li>
					{/each}
				</ul>
				{#if order.note}<p class="mb-3 text-sm text-slate-700">Catatan: {order.note}</p>{/if}
				<div class="flex flex-col gap-0.5">
					<span class="text-[13px] font-bold text-slate-600">
						{#if pendingApproval}
							{order.group?.retryPayment ? 'QRIS belum tersedia' : 'Menunggu persetujuan'}
						{:else}
							{order.state === 'PAID' ? 'QRIS terverifikasi' : 'Cek QRIS masuk'}
						{/if}
					</span>
					<strong
						class="text-[clamp(1.75rem,8vw,2.25rem)] leading-tight font-extrabold tracking-tight text-pink-700 tabular-nums"
						>Rp {formatRupiah(order.payTotal)}</strong
					>
				</div>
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
							class="min-h-12 flex-[2] cursor-pointer rounded-full bg-emerald-700 px-3 text-sm font-bold text-white transition hover:bg-emerald-800 active:scale-[0.98] disabled:opacity-50"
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
