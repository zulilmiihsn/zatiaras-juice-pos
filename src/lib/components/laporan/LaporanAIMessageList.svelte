<script lang="ts">
	import { renderMarkdown } from '$lib/utils/markdown';
	import Bot from '@lucide/svelte/icons/bot';
	import Globe from '@lucide/svelte/icons/globe';
	import Copy from '@lucide/svelte/icons/copy';
	import Check from '@lucide/svelte/icons/check';
	import type { createAiReportState } from '$lib/stores/aiReportState.svelte';
	import type { AiQuickFollowUp, AiSuggestion } from './laporanAiPresets';

	type AiReportState = ReturnType<typeof createAiReportState>;

	let {
		messages,
		isLoading,
		branchName,
		visibleSuggestions,
		visibleFollowUps,
		copiedId,
		copyFailedId,
		onAsk,
		onCopy
	}: {
		messages: AiReportState['messages'];
		isLoading: boolean;
		branchName: string;
		visibleSuggestions: AiSuggestion[];
		visibleFollowUps: AiQuickFollowUp[];
		copiedId: string | null;
		copyFailedId: string | null;
		onAsk: (question: string) => void;
		onCopy: (id: string, text: string) => void;
	} = $props();
</script>

{#if messages.length === 0}
	<!-- Welcome State Sederhana & Ramah -->
	<div class="flex flex-col items-center py-3 text-center">
		<div
			class="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-pink-100 bg-pink-50 text-pink-600 shadow-2xs"
		>
			<Bot size={24} class="stroke-[2.2]" />
		</div>
		<h4 class="text-sm font-black text-slate-900 sm:text-base">Ada yang bisa dibantu?</h4>
		<p class="mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
			Tanyakan apa saja seputar performa penjualan, laba, stok bahan, atau tren minuman tokomu.
		</p>

		<!-- Rekomendasi Pertanyaan Bersih -->
		<div class="mt-5 flex w-full flex-col gap-2">
			<span class="text-left text-[11px] font-bold tracking-wider text-slate-400 uppercase">
				Rekomendasi Pertanyaan
			</span>
			<div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
				{#each visibleSuggestions as item (item.query)}
					{const IconComponent = $derived(item.icon)}
					<button
						type="button"
						onclick={() => onAsk(item.query)}
						class="group flex cursor-pointer items-center gap-3 rounded-2xl border border-slate-200/80 bg-white p-3 text-left shadow-2xs transition-all hover:border-pink-300 hover:bg-pink-50/40 active:scale-[0.98]"
					>
						<div
							class="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-pink-50 text-pink-600 transition-colors group-hover:bg-pink-100"
						>
							<IconComponent size={17} class="stroke-[2.2]" />
						</div>
						<div class="min-w-0 flex-1">
							<div
								class="text-xs font-bold text-slate-800 transition-colors group-hover:text-pink-700"
							>
								{item.title}
							</div>
							<div class="truncate text-[11px] text-slate-500">
								{item.desc}
							</div>
						</div>
					</button>
				{/each}
			</div>
		</div>
	</div>
{:else}
	<!-- Percakapan Aktif Multi-Turn -->
	{#each messages as msg (msg.id)}
		{#if msg.role === 'user'}
			<!-- Bubble Pertanyaan User -->
			<div class="flex w-full justify-end">
				<div
					class="max-w-[85%] rounded-2xl rounded-tr-xs bg-gradient-to-r from-pink-600 to-rose-600 px-4 py-2.5 text-xs font-bold break-words text-white shadow-sm sm:text-sm"
				>
					{msg.content}
				</div>
			</div>
		{:else}
			<!-- Bubble Jawaban AI -->
			<div class="flex w-full min-w-0 items-start gap-2 sm:gap-2.5">
				<div
					class="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-xl bg-pink-50 text-pink-600 shadow-2xs sm:h-8 sm:w-8"
				>
					{#if msg.isStreaming}
						<Bot size={15} class="animate-bounce stroke-[2.2]" />
					{:else}
						<Bot size={15} class="stroke-[2.2]" />
					{/if}
				</div>
				<!-- Replacing streaming HTML must not detach the native gesture's hit target. -->
				<div
					class={[
						'min-w-0 flex-1 overflow-hidden rounded-2xl rounded-tl-xs border border-slate-200/80 bg-white p-3.5 shadow-sm sm:p-4',
						{ 'pointer-events-none': msg.isStreaming }
					]}
				>
					{#if (msg.dateRange?.start && msg.dateRange?.end) || msg.webSearch}
						<div
							class="mb-2 flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-100 pb-2"
						>
							<div class="flex flex-wrap items-center gap-1.5">
								{#if msg.dateRange?.start && msg.dateRange?.end}
									<span
										class="inline-flex items-center rounded-md border border-pink-100 bg-pink-50 px-2 py-0.5 text-[10px] font-bold text-pink-700"
									>
										Periode: {msg.dateRange.start} s/d {msg.dateRange.end}
									</span>
								{/if}
								{#if msg.webSearch}
									<span
										class="inline-flex items-center gap-1 rounded-md border border-sky-100 bg-sky-50 px-2 py-0.5 text-[10px] font-bold text-sky-700"
									>
										<Globe size={11} class="stroke-[2.5]" />
										Riset Pasar Web
									</span>
								{/if}
							</div>

							{#if msg.content && !msg.isStreaming}
								<button
									type="button"
									onclick={() => onCopy(msg.id, msg.content)}
									class="flex cursor-pointer items-center gap-1 rounded-md border px-2 py-0.5 text-[10px] font-bold active:scale-95 {copyFailedId ===
									msg.id
										? 'border-rose-200 bg-rose-50 text-rose-600'
										: 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'}"
									title="Salin analisis"
								>
									{#if copiedId === msg.id}
										<Check size={11} class="stroke-[2.5] text-emerald-600" />
										<span class="text-emerald-600">Tersalin</span>
									{:else if copyFailedId === msg.id}
										<span>Gagal menyalin</span>
									{:else}
										<Copy size={11} class="stroke-[2.2]" />
										<span>Salin</span>
									{/if}
								</button>
							{/if}
						</div>
					{/if}

					{#if msg.isStreaming && !msg.content}
						<div class="flex items-center gap-2 py-1">
							<div class="flex items-center gap-1.5">
								<span class="h-2 w-2 animate-bounce rounded-full bg-pink-600"></span>
								<span
									class="h-2 w-2 animate-bounce rounded-full bg-pink-600 [animation-delay:0.15s]"
								></span>
								<span class="h-2 w-2 animate-bounce rounded-full bg-pink-600 [animation-delay:0.3s]"
								></span>
							</div>
							<span class="text-xs font-bold text-slate-500">
								{msg.webSearch ? 'Mencari data tren web...' : 'Menganalisis data transaksi toko...'}
							</span>
						</div>
					{:else}
						<div
							class="prose prose-sm max-w-none min-w-0 [overflow-wrap:anywhere] break-words text-slate-800"
						>
							<!-- renderMarkdown meng-escape semua &, <, > sebelum menyusun tag aman -->
							<!-- eslint-disable-next-line svelte/no-at-html-tags -->
							{@html renderMarkdown(msg.content)}
						</div>
						{#if msg.isStreaming}
							<span
								class="inline-block h-3.5 w-1 animate-pulse rounded-full bg-pink-500 align-middle"
							></span>
						{/if}
					{/if}

					<div class="mt-3 border-t border-slate-100 pt-2 text-[10px] text-slate-400">
						Analisis AI berbasis data cabang {branchName || 'terpilih'}.
					</div>
				</div>
			</div>
		{/if}
	{/each}

	<!-- Saran Pertanyaan Lanjutan -->
	{#if !isLoading}
		<div class="mt-1 flex flex-wrap gap-1.5 pt-1">
			{#each visibleFollowUps as item (item.query)}
				<button
					type="button"
					onclick={() => onAsk(item.query)}
					class="cursor-pointer rounded-full border border-pink-200 bg-white px-3 py-1 text-[11px] font-bold text-pink-700 shadow-2xs hover:bg-pink-50 active:scale-95"
				>
					{item.label}
				</button>
			{/each}
		</div>
	{/if}
{/if}
