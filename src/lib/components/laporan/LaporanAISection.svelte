<script lang="ts">
	import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
	import BotMessageSquare from '@lucide/svelte/icons/bot-message-square';
	import X from '@lucide/svelte/icons/x';
	import Send from '@lucide/svelte/icons/send';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
	import Square from '@lucide/svelte/icons/square';
	import { onMount, onDestroy, untrack } from 'svelte';
	import { stockPolicyState } from '$lib/stores/stockPolicyState.svelte';

	import AppModal from '$lib/components/shared/AppModal.svelte';
	import { createAiReportState } from '$lib/stores/aiReportState.svelte';
	import LaporanAIMessageList from './LaporanAIMessageList.svelte';
	import { AI_QUICK_FOLLOW_UPS, AI_SUGGESTIONS } from './laporanAiPresets';

	const s = createAiReportState();
	let aiQuestion = $state('');
	let showAiModal = $state(false);
	let chatContainer = $state<HTMLDivElement | null>(null);
	let followLatest = true;
	let lastScrollTop = 0;
	let touchY: number | null = null;
	let touchMoved = false;
	let touchDirection = 0;
	let followedBeforeTouch = false;
	let copiedId = $state<string | null>(null);
	let copyFailedId = $state<string | null>(null);

	const visibleSuggestions = $derived(
		stockPolicyState.ignored ? AI_SUGGESTIONS.filter((item) => item.id !== 'stok') : AI_SUGGESTIONS
	);
	const visibleFollowUps = $derived(
		stockPolicyState.ignored
			? AI_QUICK_FOLLOW_UPS.filter((item) => item.label !== 'Cek Stok Kritis')
			: AI_QUICK_FOLLOW_UPS
	);

	onMount(() => {
		s.mount();
		void stockPolicyState.refresh();
	});
	onDestroy(s.destroy);

	$effect.pre(() => {
		const count = s.messages.length;
		const loading = s.isLoading;
		if (chatContainer && (count > 0 || loading)) untrack(scrollToBottom);
	});

	function handleChatScroll() {
		if (!chatContainer) return;
		const { scrollTop } = chatContainer;
		if (scrollTop < lastScrollTop) {
			followLatest = false;
		} else if (touchY === null && scrollTop > lastScrollTop && isNearBottom()) {
			followLatest = true;
		}
		lastScrollTop = scrollTop;
	}

	function isNearBottom() {
		return (
			chatContainer !== null &&
			chatContainer.scrollHeight - chatContainer.clientHeight - chatContainer.scrollTop <= 24
		);
	}

	function handleScrollIntent(delta: number) {
		// Native panning and token rendering can run before the resulting scroll event reaches JS.
		if (delta < 0) followLatest = false;
		else if (delta > 0 && isNearBottom()) followLatest = true;
	}

	function handleTouchStart(event: TouchEvent) {
		touchY = event.touches.length === 1 ? event.touches[0].clientY : null;
		touchMoved = false;
		touchDirection = 0;
		followedBeforeTouch = followLatest;
		if (touchY !== null) followLatest = false;
	}

	function handleTouchMove(event: TouchEvent) {
		const next = event.touches.length === 1 ? event.touches[0].clientY : null;
		if (touchY !== null && next !== null) {
			if (touchY !== next) {
				touchMoved = true;
				touchDirection = touchY - next;
			}
			handleScrollIntent(touchDirection);
		}
		touchY = next;
	}

	function handleTouchEnd(event: TouchEvent) {
		if (
			event.type === 'touchend' &&
			((!touchMoved && followedBeforeTouch) || (touchDirection > 0 && isNearBottom()))
		)
			followLatest = true;
		touchY = null;
	}

	function scrollToBottom() {
		// Capture manual movement before rendering adds height, even if its scroll event is pending.
		handleChatScroll();
		const container = chatContainer;
		if (container && followLatest) {
			requestAnimationFrame(() => {
				// User scrolling or closing the modal can invalidate a queued update.
				if (chatContainer === container && followLatest) {
					container.scrollTop = container.scrollHeight;
					lastScrollTop = container.scrollTop;
				}
			});
		}
	}

	async function handleCopy(id: string, text: string) {
		try {
			await navigator.clipboard.writeText(text);
			copiedId = id;
			copyFailedId = null;
			setTimeout(() => {
				if (copiedId === id) copiedId = null;
			}, 2000);
		} catch {
			copyFailedId = id;
			setTimeout(() => {
				if (copyFailedId === id) copyFailedId = null;
			}, 2500);
		}
	}

	function handleStopStreaming() {
		s.stop();
	}

	function handleResetChat() {
		s.reset();
		aiQuestion = '';
	}

	function handleAiClose() {
		showAiModal = false;
	}

	function handleAiAsk(question: string) {
		if (!question.trim()) return;
		aiQuestion = '';
		showAiModal = true;
		followLatest = true;
		lastScrollTop = 0;
		void s.ask(question);
	}
</script>

<!-- ─── 1. FLOATING ACTION BUTTON (FAB) TEMA PINK RESMI ZATIARAS ─────────────── -->
<div class="z-fab fixed right-4 bottom-20 sm:right-6 sm:bottom-24">
	<button
		type="button"
		onclick={() => (showAiModal = true)}
		class="group flex cursor-pointer items-center gap-2.5 rounded-full border border-white/40 bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3 pr-5 pl-4 text-white shadow-xl shadow-pink-500/30 backdrop-blur-md transition-all duration-200 hover:scale-105 hover:shadow-2xl hover:shadow-pink-500/40 active:scale-95"
		aria-label="Buka Asisten AI"
	>
		<div class="flex h-7 w-7 items-center justify-center rounded-full bg-white/20 shadow-2xs">
			<BotMessageSquare class="h-4 w-4 stroke-[2.2] text-white" />
		</div>
		<span class="drop-shadow-2xs text-xs font-black tracking-wide sm:text-sm">Tanya AI</span>
	</button>
</div>

<!-- ─── 2. ASSISTANT MODAL DIALOG (PORTAL KE BODY, BEBAS TUMPUKAN APPNAV) ─── -->
<AppModal
	open={showAiModal}
	label="Asisten AI Zatiaras"
	size="custom"
	align="center"
	zClass="z-dialog"
	backdropClass="bg-black/60 p-3 backdrop-blur-xs sm:p-5"
	panelClass="h-[78dvh] max-h-[78dvh] max-w-lg rounded-[28px] bg-white shadow-2xl transition-all duration-200 sm:h-[620px] sm:max-h-[85dvh]"
	onClose={handleAiClose}
>
	<!-- Action portal agar modal menempel langsung ke document.body dan tidak tertutup AppNav -->
	<!-- Header Modal Gradien Pink Khas Zatiaras -->
	<div
		class="relative overflow-hidden bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 px-5 py-4 text-white shadow-sm"
	>
		<div class="relative z-10 flex items-center justify-between">
			<div class="flex items-center gap-3">
				<div
					class="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-white/30 bg-white/20 shadow-xs backdrop-blur-md"
				>
					<BotMessageSquare class="h-5 w-5 stroke-[2.2] text-white" />
				</div>
				<div>
					<h3 class="text-sm font-black tracking-tight text-white sm:text-base">
						Asisten AI Zatiaras
					</h3>
					<div class="flex items-center gap-1.5 text-[11px] font-medium text-pink-100">
						<span class="h-2 w-2 animate-pulse rounded-full bg-emerald-400"></span>
						<span>Analisis Data Bisnis Cabang {selectedBranch.value || 'Aktif'}</span>
					</div>
				</div>
			</div>

			<div class="flex items-center gap-1.5">
				{#if s.messages.length > 0}
					<button
						type="button"
						onclick={handleResetChat}
						class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-white/20 text-white transition-all hover:bg-white/30 active:scale-95"
						title="Mulai Percakapan Baru"
						aria-label="Reset Percakapan"
					>
						<RotateCcw size={15} class="stroke-[2.2]" />
					</button>
				{/if}
				<button
					type="button"
					onclick={handleAiClose}
					class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-white/20 text-white transition-all hover:bg-white/30 active:scale-95"
					aria-label="Tutup Asisten AI"
				>
					<X size={17} class="stroke-[2.5]" />
				</button>
			</div>
		</div>
	</div>

	<!-- Body Konten Percakapan / Saran Bersih -->
	<div
		bind:this={chatContainer}
		role="region"
		aria-label="Percakapan Asisten AI"
		onscroll={handleChatScroll}
		onwheel={(event) => handleScrollIntent(event.deltaY)}
		ontouchstart={handleTouchStart}
		ontouchmove={handleTouchMove}
		ontouchend={handleTouchEnd}
		ontouchcancel={handleTouchEnd}
		class="bg-canvas flex flex-1 flex-col gap-3.5 overflow-y-auto overscroll-y-contain p-4 sm:p-5"
	>
		<LaporanAIMessageList
			messages={s.messages}
			isLoading={s.isLoading}
			branchName={selectedBranch.value}
			{visibleSuggestions}
			{visibleFollowUps}
			{copiedId}
			{copyFailedId}
			onAsk={handleAiAsk}
			onCopy={handleCopy}
		/>
	</div>

	<!-- Input Bar Bawah Berwarna Tema Pink -->
	<div class="border-t border-pink-100/80 bg-white p-2.5 pb-3 sm:p-4 sm:pb-4">
		<form
			onsubmit={(e) => {
				e.preventDefault();
				if (s.isLoading) {
					handleStopStreaming();
				} else {
					handleAiAsk(aiQuestion);
				}
			}}
			class="flex items-center gap-2"
		>
			<input
				type="text"
				aria-label="Pertanyaan untuk asisten AI"
				placeholder="Ketik pertanyaan untuk asisten AI..."
				bind:value={aiQuestion}
				class="flex-1 rounded-2xl border border-pink-200/90 bg-pink-50/40 px-3.5 py-2 text-xs font-bold text-slate-900 transition-colors focus:border-pink-500 focus:bg-white focus:outline-none sm:px-4 sm:py-2.5 sm:text-sm"
			/>
			{#if s.isLoading}
				<button
					type="button"
					onclick={handleStopStreaming}
					class="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-2xl bg-rose-500 text-white shadow-md shadow-rose-500/25 transition-all hover:bg-rose-600 active:scale-95"
					title="Hentikan respons AI"
					aria-label="Hentikan respons AI"
				>
					<Square size={14} class="fill-current" />
				</button>
			{:else}
				<button
					type="submit"
					disabled={!aiQuestion.trim()}
					class="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-2xl bg-gradient-to-r from-pink-600 to-rose-600 text-white shadow-md shadow-pink-500/25 transition-all hover:opacity-95 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none"
					title="Kirim pertanyaan"
					aria-label="Kirim pertanyaan"
				>
					<Send size={16} class="stroke-[2.5]" />
				</button>
			{/if}
		</form>
	</div>
</AppModal>
