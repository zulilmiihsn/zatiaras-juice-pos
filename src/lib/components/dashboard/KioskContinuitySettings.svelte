<script lang="ts">
	import { onMount } from 'svelte';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import ShieldCheck from '@lucide/svelte/icons/shield-check';
	import { fetchWithCsrfRetry } from '$lib/utils/csrf';

	let {
		kioskPilot = null,
		kioskBranch
	}: { kioskPilot?: 'staging' | 'production' | null; kioskBranch: string } = $props();
	type Status = { shift: 'uninitialized' | 'open' | 'closed'; pending: number; paused: boolean };
	const branchLabel = $derived(
		kioskBranch ? kioskBranch.charAt(0).toUpperCase() + kioskBranch.slice(1) : ''
	);
	let status = $state<Status | null>(null);
	let busy = $state<'status' | 'activate' | 'catalog' | null>(null);
	let confirmed = $state(false);
	let notice = $state<{ kind: 'success' | 'error'; text: string } | null>(null);
	const modeLabel = $derived(
		!kioskPilot
			? 'Belum tersedia'
			: status?.paused
				? 'Dijeda'
				: status?.shift === 'uninitialized'
					? 'Belum aktif'
					: status
						? 'Aktif'
						: busy === 'status'
							? 'Memeriksa…'
							: 'Belum diketahui'
	);
	const shiftLabel = $derived(
		status?.shift === 'open' ? 'Buka' : status?.shift === 'closed' ? 'Tutup' : '—'
	);
	const canActivate = $derived(
		Boolean(
			kioskPilot && status?.shift === 'uninitialized' && !status.paused && status.pending === 0
		)
	);

	onMount(() => {
		if (kioskPilot) void checkCoordinator();
	});

	async function readStatus() {
		const response = await fetch('/api/perangkat-kasir', { cache: 'no-store' });
		if (!response.ok) throw new Error('Status tidak tersedia');
		const next: Status = await response.json();
		if (
			!next ||
			!['open', 'closed', 'uninitialized'].includes(next.shift) ||
			typeof next.paused !== 'boolean' ||
			!Number.isSafeInteger(next.pending) ||
			next.pending < 0
		)
			throw new Error('Status tidak valid');
		status = next;
	}

	async function checkCoordinator() {
		if (busy || !kioskPilot) return;
		busy = 'status';
		confirmed = false;
		notice = null;
		try {
			await readStatus();
		} catch {
			status = null;
			confirmed = false;
			notice = { kind: 'error', text: 'Status belum tersedia. Jangan anggap antrean kosong.' };
		} finally {
			busy = null;
		}
	}

	async function activatePilot() {
		if (!canActivate || !kioskBranch || busy || !confirmed) return;
		busy = 'activate';
		notice = null;
		try {
			const res = await fetchWithCsrfRetry('/api/perangkat-kasir', {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ confirm: `${kioskBranch}-${kioskPilot}` })
			});
			const result = await res.json().catch(() => null);
			if (!res.ok || result?.success !== true)
				throw new Error(
					result?.message || 'Aktivasi belum terkonfirmasi. Periksa status sebelum membuka toko.'
				);
			confirmed = false;
			status = null;
			try {
				await readStatus();
				notice = { kind: 'success', text: 'Pengaturan tersimpan. Kasir bisa masuk seperti biasa.' };
			} catch {
				notice = {
					kind: 'error',
					text: 'Pengaturan tersimpan, tapi status belum terbaca. Periksa status sebelum membuka toko.'
				};
			}
		} catch (cause) {
			status = null;
			confirmed = false;
			notice = {
				kind: 'error',
				text: cause instanceof Error ? cause.message : 'Aktivasi belum terkonfirmasi.'
			};
		} finally {
			busy = null;
		}
	}

	async function prepareCatalog() {
		if (busy) return;
		busy = 'catalog';
		notice = null;
		try {
			const res = await fetchWithCsrfRetry('/api/perangkat-kasir', { method: 'PUT' });
			notice = res.ok
				? { kind: 'success', text: 'Katalog kios diperbarui. Status cabang tidak berubah.' }
				: { kind: 'error', text: 'Katalog belum siap. Periksa koneksi dan coba lagi.' };
		} catch {
			notice = {
				kind: 'error',
				text: 'Katalog belum terkonfirmasi. Periksa koneksi lalu coba lagi.'
			};
		} finally {
			busy = null;
		}
	}
</script>

<section class="soft-float-card space-y-4 p-4 sm:p-5" aria-label="Mode cadangan kasir">
	<header class="flex flex-wrap items-start gap-3">
		<div
			class="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-pink-50 text-pink-600"
		>
			<ShieldCheck class="h-5 w-5" aria-hidden="true" />
		</div>
		<div class="min-w-0 flex-1">
			<h2 class="text-base font-bold text-slate-900">Mode cadangan kasir</h2>
			<p class="mt-1 text-sm text-slate-600">
				{branchLabel ? `${branchLabel} · ` : ''}Masuk di setiap HP saat database tersedia agar mode
				cadangan siap.
			</p>
		</div>
		<span
			class="rounded-full px-3 py-1 text-xs font-bold {modeLabel === 'Aktif'
				? 'bg-emerald-50 text-emerald-800'
				: 'bg-slate-100 text-slate-700'}">{modeLabel}</span
		>
	</header>

	{#if kioskPilot}
		<dl class="grid grid-cols-2 gap-2 rounded-2xl bg-pink-50/70 p-3" aria-live="polite">
			<div>
				<dt class="text-xs text-slate-600">Shift</dt>
				<dd class="text-sm font-bold text-slate-900">{shiftLabel}</dd>
			</div>
			<div>
				<dt class="text-xs text-slate-600">Menunggu sinkron</dt>
				<dd class="text-sm font-bold text-slate-900 tabular-nums">
					{status ? status.pending : '—'}
				</dd>
			</div>
		</dl>
		<div class="flex flex-wrap items-center justify-between gap-2">
			<p class="text-xs text-slate-600">Antrean offline di HP kasir tidak termasuk.</p>
			<button
				type="button"
				class="btn-brand-secondary min-h-11 gap-2 px-3 text-sm"
				disabled={busy !== null}
				aria-busy={busy === 'status'}
				onclick={checkCoordinator}
			>
				<RefreshCw class="h-4 w-4" aria-hidden="true" />
				{busy === 'status' ? 'Memeriksa…' : 'Periksa status'}
			</button>
		</div>
	{/if}

	{#if canActivate}
		<div class="space-y-2 rounded-2xl border border-pink-100 p-3">
			<label class="flex min-h-11 items-center gap-3 text-sm text-slate-700">
				<input
					type="checkbox"
					class="h-5 w-5 shrink-0 accent-pink-600"
					bind:checked={confirmed}
					disabled={busy !== null}
				/>
				<span>Shift tutup, antrean semua HP kosong, dan stok sudah dicocokkan.</span>
			</label>
			<button
				type="button"
				class="btn-brand-primary min-h-11 px-4 text-sm"
				disabled={busy !== null || !confirmed}
				onclick={activatePilot}>Aktifkan mode cadangan</button
			>
		</div>
	{/if}

	<details class="group border-t border-slate-200/70">
		<summary
			class="flex min-h-11 cursor-pointer items-center justify-between text-sm font-semibold text-slate-700 focus-visible:ring-2 focus-visible:ring-pink-500"
		>
			Pemeliharaan
			<ChevronDown class="h-4 w-4 group-open:rotate-180" aria-hidden="true" />
		</summary>
		<div class="flex flex-wrap items-center gap-3 pb-1">
			<button
				type="button"
				class="btn-brand-secondary min-h-11 gap-2 px-3 text-sm"
				disabled={busy !== null}
				aria-busy={busy === 'catalog'}
				onclick={prepareCatalog}
			>
				{busy === 'catalog' ? 'Memperbarui…' : 'Perbarui katalog kios'}
			</button>
			{#if kioskPilot === 'staging'}
				<a
					href="/login?kiosk=staging"
					class="flex min-h-11 items-center text-sm font-semibold text-pink-700 underline"
					>Login uji Balikpapan</a
				>
			{/if}
		</div>
	</details>
	{#if notice}
		<p
			role="status"
			class="rounded-xl px-3 py-2 text-sm {notice.kind === 'error'
				? 'bg-amber-50 text-amber-900'
				: 'bg-emerald-50 text-emerald-800'}"
		>
			{notice.text}
		</p>
	{/if}
</section>
