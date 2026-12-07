<script lang="ts">
	import type { Snippet } from 'svelte';
	import type WifiOff from '@lucide/svelte/icons/wifi-off';
	import X from '@lucide/svelte/icons/x';

	let {
		icon: Icon,
		title,
		description,
		tone = 'neutral',
		floating = false,
		onDismiss,
		children
	}: {
		icon: typeof WifiOff;
		title: string;
		description?: string;
		tone?: 'neutral' | 'attention';
		floating?: boolean;
		onDismiss?: () => void;
		children?: Snippet;
	} = $props();
</script>

<div
	class="flex items-start gap-3 rounded-2xl border px-3.5 py-3 {tone === 'attention'
		? floating
			? 'border-amber-200/90 bg-amber-50/95 text-amber-950 shadow-xl ring-1 shadow-amber-950/10 ring-amber-500/15 backdrop-blur-xl'
			: 'border-amber-200 bg-amber-50 text-amber-950'
		: floating
			? 'border-pink-100/90 bg-white/95 text-slate-900 shadow-xl ring-1 shadow-pink-950/10 ring-pink-500/10 backdrop-blur-xl'
			: 'border-slate-200 bg-white text-slate-900'}"
>
	<span
		class="grid size-8 shrink-0 place-items-center rounded-xl {tone === 'attention'
			? 'bg-amber-100 text-amber-800'
			: floating
				? 'bg-pink-50 text-pink-600'
				: 'bg-slate-100 text-slate-600'}"
	>
		<Icon class="size-4" aria-hidden="true" />
	</span>
	<div class="min-w-0 flex-1">
		<div role="status" class="wrap-break-word">
			<p class="text-sm leading-5 font-semibold">{title}</p>
			{#if description}
				<p
					class="mt-0.5 text-xs leading-5 {tone === 'attention'
						? 'text-amber-900'
						: 'text-slate-600'}"
				>
					{description}
				</p>
			{/if}
		</div>
		{@render children?.()}
	</div>
	{#if onDismiss}
		<button
			type="button"
			onclick={onDismiss}
			aria-label="Sembunyikan status"
			class="-mt-1 -mr-1.5 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full transition-colors {tone ===
			'attention'
				? 'text-amber-700 hover:bg-amber-100'
				: 'text-slate-400 hover:bg-slate-100 hover:text-slate-700'}"
		>
			<X class="size-4" aria-hidden="true" />
		</button>
	{/if}
</div>
