<script lang="ts">
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import Check from '@lucide/svelte/icons/check';
	import MessageSquareText from '@lucide/svelte/icons/message-square-text';
	import OrderContact from '$lib/components/antrean/OrderContact.svelte';
	import HeaderBackButton from '$lib/components/shared/HeaderBackButton.svelte';
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import { customerFeedback } from '$lib/stores/customerFeedback.svelte';

	const feedback = $derived(customerFeedback.current);

	$effect(() => {
		if (feedback?.items.length) feedback.markSeen();
	});

	const time = new Intl.DateTimeFormat('id-ID', {
		day: 'numeric',
		month: 'short',
		hour: '2-digit',
		minute: '2-digit',
		timeZone: 'Asia/Makassar'
	});
</script>

<div class="page-content bg-canvas flex min-h-dvh flex-col pb-20">
	<PageHeader variant="compact">
		<div class="mx-auto flex w-full max-w-5xl items-center justify-between">
			<HeaderBackButton href="/pengaturan/pemilik" label="Kembali ke Pengaturan Pemilik">
				<ArrowLeft class="h-5 w-5 stroke-[2.2]" />
			</HeaderBackButton>
			<h1 class="text-lg font-bold tracking-tight text-white drop-shadow-xs">Masukan Pelanggan</h1>
			<div class="h-10 w-10"></div>
		</div>
	</PageHeader>

	<div class="relative z-20 mx-auto -mt-6 flex w-full max-w-3xl flex-1 flex-col gap-3 px-4 md:px-6">
		{#if feedback?.message}
			<p role="alert" class="soft-float-card p-4 text-center text-sm font-bold text-rose-700">
				{feedback.message}
			</p>
		{/if}
		{#if feedback?.items.length}
			<ul class="flex flex-col gap-3">
				{#each feedback.items as item (item.id)}
					<li class="soft-float-card p-4 md:p-5 {item.done ? 'opacity-60' : ''}">
						<div class="flex items-baseline justify-between gap-3">
							<h2 class="text-sm font-black text-slate-900">{item.topic}</h2>
							<time
								datetime={new Date(item.createdAt).toISOString()}
								class="shrink-0 text-xs text-slate-500">{time.format(item.createdAt)}</time
							>
						</div>
						<p class="mt-2 text-sm leading-relaxed break-words whitespace-pre-wrap text-slate-700">
							{item.note}
						</p>
						{#if item.orderId}
							<p class="mt-2 text-xs font-bold text-slate-500">Pesanan {item.orderId}</p>
						{/if}
						<div class="mt-3 flex flex-wrap items-center justify-between gap-2">
							<OrderContact
								phone={item.whatsapp ?? undefined}
								label="Balas WhatsApp"
								message="Halo, Kak! Kami dari Zatiaras Juice. Terima kasih atas masukannya."
							/>
							{#if item.done}
								<span class="ml-auto flex items-center gap-1 text-sm font-bold text-emerald-700">
									<Check class="h-4 w-4" aria-hidden="true" /> Selesai
								</span>
							{:else}
								<button
									type="button"
									class="btn-brand-primary ml-auto min-h-11 gap-1.5 px-4 text-sm focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 focus-visible:outline-none active:scale-[0.98] disabled:opacity-50"
									disabled={feedback.busyId !== null}
									onclick={() => feedback.finish(item.id)}
								>
									<Check class="h-4 w-4" aria-hidden="true" />
									{feedback.busyId === item.id ? 'Menyimpan…' : 'Selesai'}
								</button>
							{/if}
						</div>
					</li>
				{/each}
			</ul>
		{:else}
			<div
				class="soft-float-card flex flex-col items-center gap-3 px-6 py-12 text-center"
				role="status"
			>
				<MessageSquareText class="h-9 w-9 text-pink-500" aria-hidden="true" />
				{#if feedback?.status === 'unavailable'}
					<p class="text-sm font-bold text-slate-900">Masukan belum bisa dimuat</p>
					<button
						type="button"
						class="btn-brand-secondary min-h-11 px-4 text-sm focus-visible:ring-2 focus-visible:ring-pink-500 focus-visible:ring-offset-2 focus-visible:outline-none active:scale-[0.98]"
						onclick={() => feedback.refresh()}>Coba lagi</button
					>
				{:else}
					<p class="text-sm font-bold text-slate-900">
						{feedback?.status === 'ready' ? 'Belum ada masukan' : 'Memuat masukan…'}
					</p>
				{/if}
			</div>
		{/if}
	</div>
</div>
