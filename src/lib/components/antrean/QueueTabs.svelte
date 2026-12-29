<script lang="ts">
	import type { OrderQueueCounts, PreparationState } from '$lib/server/orderQueue/types';

	let {
		activeTab,
		started,
		incomingCount,
		tabCounts,
		tabCountsCached,
		onSelect
	}: {
		activeTab: PreparationState;
		started: boolean;
		incomingCount: number;
		tabCounts: OrderQueueCounts | null;
		tabCountsCached: boolean;
		onSelect: (tab: PreparationState) => void;
	} = $props();
</script>

<div
	class="relative flex min-w-0 rounded-full border border-white/40 bg-white/25 p-1 backdrop-blur-xl"
	role="tablist"
	aria-label="Status pesanan"
>
	<div
		class="absolute top-1 bottom-1 left-1 z-0 rounded-full bg-white shadow-md transition-transform duration-200 ease-out"
		style="width: calc((100% - 8px) / 3); transform: translateX({activeTab === 'processing'
			? '100%'
			: activeTab === 'done'
				? '200%'
				: '0'});"
	></div>
	<button
		type="button"
		role="tab"
		aria-label="Masuk"
		disabled={!started}
		aria-describedby={incomingCount ? 'queue-count-pending' : undefined}
		aria-selected={activeTab === 'pending'}
		class="z-10 flex h-9 min-h-0 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-xs font-bold transition-all duration-200 focus:outline-none max-[379px]:h-12 max-[379px]:flex-col max-[379px]:gap-0.5 md:h-10 md:text-sm {activeTab ===
		'pending'
			? 'text-pink-700'
			: 'text-white'}"
		onclick={() => {
			onSelect('pending');
		}}
	>
		Masuk
		{#if incomingCount > 0}
			<span
				id="queue-count-pending"
				data-testid="queue-tab-count"
				class="queue-tab-count"
				class:queue-tab-count-active={activeTab === 'pending'}
				title={tabCountsCached ? 'Pesanan tersimpan di perangkat' : 'Jumlah pesanan masuk'}
				>{incomingCount}</span
			>
		{/if}
	</button>
	<button
		type="button"
		role="tab"
		aria-label="Diproses"
		disabled={!started}
		aria-describedby={tabCounts?.processing ? 'queue-count-processing' : undefined}
		aria-selected={activeTab === 'processing'}
		class="z-10 flex h-9 min-h-0 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-xs font-bold transition-all duration-200 focus:outline-none max-[379px]:h-12 max-[379px]:flex-col max-[379px]:gap-0.5 md:h-10 md:text-sm {activeTab ===
		'processing'
			? 'text-pink-700'
			: 'text-white'}"
		onclick={() => onSelect('processing')}
	>
		Diproses
		{#if tabCounts && tabCounts.processing > 0}
			<span
				id="queue-count-processing"
				data-testid="queue-tab-count"
				class="queue-tab-count"
				class:queue-tab-count-active={activeTab === 'processing'}
				title={tabCountsCached ? 'Pesanan tersimpan di perangkat' : 'Jumlah pesanan diproses'}
				>{tabCounts.processing}</span
			>
		{/if}
	</button>
	<button
		type="button"
		role="tab"
		aria-label="Selesai"
		disabled={!started}
		aria-selected={activeTab === 'done'}
		class="z-10 flex h-9 min-h-0 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1 rounded-full px-1 text-xs font-bold transition-all duration-200 focus:outline-none max-[379px]:h-12 max-[379px]:flex-col max-[379px]:gap-0.5 md:h-10 md:text-sm {activeTab ===
		'done'
			? 'text-pink-700'
			: 'text-white'}"
		onclick={() => onSelect('done')}
	>
		Selesai
	</button>
</div>

<style>
	.queue-tab-count {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		min-width: 1.125rem;
		height: 1.125rem;
		padding-inline: 0.25rem;
		border-radius: 999px;
		background: rgb(255 255 255 / 20%);
		color: inherit;
		font-size: 0.625rem;
		font-weight: 700;
		font-variant-numeric: tabular-nums;
		line-height: 1;
	}

	.queue-tab-count-active {
		background: var(--color-pink-100);
		color: var(--color-pink-700);
	}
</style>
