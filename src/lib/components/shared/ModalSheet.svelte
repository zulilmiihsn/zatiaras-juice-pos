<script lang="ts">
	import type { Snippet } from 'svelte';
	import { fly } from 'svelte/transition';
	import { cubicOut } from 'svelte/easing';
	import X from '@lucide/svelte/icons/x';
	import DialogRoot from './DialogRoot.svelte';

	interface ModalSheetProps {
		open?: boolean;
		title?: string;
		/** Nama dialog bila memakai `header` kustom tanpa `title`. */
		label?: string;
		showCloseButton?: boolean;
		onClose?: () => void;
		children?: Snippet;
		footer?: Snippet;
		header?: Snippet;
	}

	let {
		open = $bindable(false),
		title = '',
		label,
		showCloseButton = false,
		onClose,
		children,
		footer,
		header
	}: ModalSheetProps = $props();

	// Id judul unik per instance agar sheet bertumpuk tidak
	// saling meminjam nama; header kustom memakai `label`.
	const uid = $props.id();
	const titleId = `${uid}-title`;
	const labelledby = $derived(!header && title ? titleId : undefined);

	function close() {
		open = false;
		onClose?.();
	}

	// Gesture swipe-down untuk menutup bottom sheet pada perangkat sentuh
	let startY = 0;
	let currentY = 0;
	let sheet: HTMLDivElement | undefined = $state();
	let dragging = false;
	let allowDrag = false;

	function resetDragState() {
		dragging = false;
		allowDrag = false;
		startY = 0;
		currentY = 0;
		if (sheet) {
			sheet.style.transform = '';
		}
	}

	function onTouchStart(e: TouchEvent) {
		const target = e.target as HTMLElement;
		if (
			target.classList.contains('sheet-dragbar') ||
			target.classList.contains('sheet-header') ||
			target.closest('.sheet-drag-area')
		) {
			allowDrag = true;
		} else {
			allowDrag = false;
		}
		if (allowDrag) {
			dragging = true;
			startY = e.touches[0].clientY;
			currentY = startY;
		}
	}
	function onTouchMove(e: TouchEvent) {
		if (!dragging || !allowDrag) return;
		currentY = e.touches[0].clientY;
		const diff = currentY - startY;
		if (diff > 0 && sheet) {
			sheet.style.transform = `translateY(${diff}px)`;
		}
	}
	function onTouchEnd() {
		if (!allowDrag) return;
		const delta = currentY - startY;
		resetDragState();
		if (delta > 80) {
			close();
		}
	}
	function onTouchCancel() {
		resetDragState();
	}
</script>

<DialogRoot
	{open}
	{labelledby}
	label={label || title || undefined}
	onClose={close}
	fadeDuration={220}
	class="z-sheet items-end justify-center bg-slate-900/45 backdrop-blur-[4px]"
>
	<!-- Delegasi ke kebijakan kanonik tunggal. -->
	<div
		class="modal-sheet w-full max-w-[100vw] overflow-x-hidden px-0 pt-2 pb-0 sm:px-0"
		transition:fly|global={{ y: 380, duration: 280, easing: cubicOut }}
		role="document"
		bind:this={sheet}
		ontouchstart={onTouchStart}
		ontouchmove={onTouchMove}
		ontouchend={onTouchEnd}
		ontouchcancel={onTouchCancel}
		tabindex="-1"
	>
		<div
			class="sheet-drag-area flex w-full cursor-grab justify-center pt-1 pb-1 active:cursor-grabbing"
		>
			<div class="sheet-dragbar" role="presentation"></div>
		</div>

		{#if header}
			{@render header()}
		{:else if title}
			<div
				class="sheet-header flex items-center justify-between border-b border-slate-100/80 px-5 pt-1 pb-3"
			>
				<span id={titleId} class="truncate text-base font-extrabold text-slate-800">{title}</span>
				{#if showCloseButton}
					<button
						type="button"
						onclick={close}
						aria-label="Tutup modal"
						class="flex h-8 w-8 cursor-pointer items-center justify-center rounded-full bg-slate-100 text-slate-500 transition-all hover:bg-slate-200 hover:text-slate-800 active:scale-90"
					>
						<X class="h-4 w-4 stroke-[2.2]" />
					</button>
				{/if}
			</div>
		{/if}

		<div class="sheet-content min-h-0 flex-1 overflow-y-auto px-4 sm:px-6">
			{@render children?.()}
		</div>

		{#if footer}
			<div
				class="sheet-footer z-20 w-full max-w-[100vw] shrink-0 border-t border-slate-100 bg-white/98 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_24px_rgba(0,0,0,0.06)] backdrop-blur-md sm:px-6"
			>
				{@render footer()}
			</div>
		{/if}
	</div>
</DialogRoot>

<style>
	.modal-sheet {
		position: relative;
		width: 100%;
		max-width: 480px;
		margin: 0 auto;
		background: #ffffff;
		border-radius: 28px 28px 0 0;
		box-shadow: 0 -8px 32px rgba(0, 0, 0, 0.16);
		min-height: 120px;
		max-height: 88dvh;
		display: flex;
		flex-direction: column;
		height: auto;
		overflow: hidden;
	}
	@media (min-width: 768px) {
		.modal-sheet {
			max-width: 620px;
			max-height: 85dvh;
			border-radius: 28px 28px 0 0;
		}
	}
	.sheet-dragbar {
		width: 44px;
		height: 5px;
		border-radius: 9999px;
		background: #cbd5e1;
		margin: 4px auto 8px;
		transition: background 0.15s ease;
	}
	.sheet-dragbar:hover {
		background: #94a3b8;
	}
	.sheet-content {
		padding-top: 6px;
		padding-bottom: 12px;
		overscroll-behavior-y: contain;
		-webkit-overflow-scrolling: touch;
	}
</style>
