<script lang="ts">
	import type { Snippet } from 'svelte';
	import type WifiOff from '@lucide/svelte/icons/wifi-off';

	let {
		icon: Icon,
		title,
		description,
		tone = 'neutral',
		children
	}: {
		icon: typeof WifiOff;
		title: string;
		description?: string;
		tone?: 'neutral' | 'attention';
		children?: Snippet;
	} = $props();
</script>

<div
	class="flex items-start gap-3 rounded-2xl border px-3.5 py-3 {tone === 'attention'
		? 'border-amber-200 bg-amber-50 text-amber-950'
		: 'border-slate-200 bg-white text-slate-900'}"
>
	<span
		class="grid size-8 shrink-0 place-items-center rounded-xl {tone === 'attention'
			? 'bg-amber-100 text-amber-800'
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
</div>
