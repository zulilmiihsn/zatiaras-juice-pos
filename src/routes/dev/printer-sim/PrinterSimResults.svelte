<script lang="ts">
	import { DOTS_PER_MM, MTP2_ASSUMPTIONS, type Mtp2Job } from '$lib/dev/printerSim/mtp2';
	import type { LinkEvent, LinkStats } from '$lib/dev/printerSim/transports';
	import { LEVEL_ICON, type SimCheck } from './simChecks';

	let {
		checks,
		job,
		stats,
		transferMs,
		printMs,
		referenceHeight,
		events,
		fmtTime
	}: {
		checks: SimCheck[];
		job: Mtp2Job | undefined;
		stats: LinkStats | null;
		transferMs: number | null;
		printMs: number | null;
		referenceHeight: number | null;
		events: LinkEvent[];
		fmtTime: (at: number) => string;
	} = $props();
</script>

<!-- Hasil -->
<section class="space-y-3 rounded-xl bg-white p-3 shadow-sm">
	<div>
		<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">Pemeriksaan</div>
		{#if checks.length === 0}
			<p class="text-xs text-slate-500">Tekan "Cetak struk contoh".</p>
		{/if}
		<ul class="space-y-1 text-xs" data-testid="checks">
			{#each checks as check, i (i)}
				<li
					data-level={check.level}
					class="flex gap-1.5 {check.level === 'fail'
						? 'text-red-700'
						: check.level === 'warn'
							? 'text-amber-700'
							: check.level === 'ok'
								? 'text-emerald-700'
								: 'text-slate-500'}"
				>
					<span>{LEVEL_ICON[check.level]}</span><span>{check.text}</span>
				</li>
			{/each}
		</ul>
	</div>
	{#if job}
		<div class="grid grid-cols-2 gap-1 text-xs">
			<span>Byte diterima</span><span class="font-mono">{job.bytesReceived}</span>
			{#if stats}<span>Tulis/potongan</span><span class="font-mono">{stats.writes}</span>{/if}
			<span>Lama transfer</span><span class="font-mono"
				>{transferMs !== null ? `${(transferMs / 1000).toFixed(1)} s` : '—'}</span
			>
			<span>Lama cetak</span><span class="font-mono"
				>{printMs !== null ? `${(printMs / 1000).toFixed(1)} s` : '—'}</span
			>
			<span>Panjang struk</span><span class="font-mono"
				>{referenceHeight !== null ? `${(referenceHeight / DOTS_PER_MM).toFixed(0)} mm` : '—'}</span
			>
		</div>
	{/if}
	<div>
		<div class="mb-1 text-xs font-semibold text-slate-500 uppercase">Log</div>
		<div
			class="h-64 overflow-auto rounded bg-slate-900 p-2 font-mono text-[11px] leading-snug text-slate-200"
		>
			{#each events.slice().reverse() as e, i (i)}
				<div
					class={e.level === 'error' ? 'text-red-400' : e.level === 'warn' ? 'text-amber-300' : ''}
				>
					{fmtTime(e.at)} [{e.channel}] {e.message}
				</div>
			{/each}
		</div>
	</div>
	<details>
		<summary class="cursor-pointer text-xs font-semibold text-slate-500 uppercase"
			>Spesifikasi &amp; asumsi</summary
		>
		<table class="mt-1 w-full text-[11px]">
			<tbody>
				{#each MTP2_ASSUMPTIONS as a (a.name)}
					<tr class="border-t"
						><td class="pr-1">{a.name}</td><td class="pr-1">{a.value}</td><td class="text-slate-500"
							>{a.basis}</td
						></tr
					>
				{/each}
			</tbody>
		</table>
	</details>
</section>
