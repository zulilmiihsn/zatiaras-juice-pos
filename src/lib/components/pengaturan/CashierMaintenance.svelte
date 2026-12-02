<script lang="ts">
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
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
	const shiftLabel = $derived(
		!status
			? 'Belum diketahui'
			: status.shift === 'open'
				? 'Buka'
				: status.shift === 'closed'
					? 'Tutup'
					: 'Belum disiapkan'
	);
	const canActivate = $derived(
		Boolean(
			kioskPilot && status?.shift === 'uninitialized' && !status.paused && status.pending === 0
		)
	);

	function onToggle(event: Event & { currentTarget: HTMLDetailsElement }) {
		if (event.currentTarget.open) void checkCoordinator();
	}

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
				? { kind: 'success', text: 'Katalog kasir diperbarui. Status cabang tidak berubah.' }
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

<details class="soft-float-card group px-4 sm:px-5" ontoggle={onToggle}>
	<summary
		class="flex min-h-11 cursor-pointer items-center justify-between gap-3 text-sm font-bold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-500"
	>
		Status dan sinkron kasir
		<ChevronDown class="h-4 w-4 shrink-0 text-slate-400 group-open:rotate-180" aria-hidden="true" />
	</summary>
	<div class="space-y-3 border-t border-slate-200/70 py-3 text-sm">
		<p class="text-slate-600">{branchLabel} · Tidak perlu dibuka untuk jualan sehari-hari.</p>
		{#if kioskPilot}
			<div aria-live="polite" aria-busy={busy === 'status'}>
				<p class="font-semibold text-slate-900">
					{#if busy === 'status'}
						Memeriksa status…
					{:else}
						Shift: {shiftLabel} · Menunggu sinkron di server: {status?.pending ?? '—'}
					{/if}
				</p>
				{#if status?.paused}<p class="text-amber-900">Kasir sedang dijeda.</p>{/if}
				<p class="mt-1 text-xs text-slate-600">
					Transaksi yang masih tersimpan di HP kasir tidak dihitung di sini.
				</p>
			</div>
		{/if}

		{#if canActivate}
			<div class="space-y-2 rounded-xl border border-slate-200 p-3">
				<label class="flex min-h-11 items-center gap-3 text-slate-700">
					<input
						type="checkbox"
						class="size-5 shrink-0 accent-pink-600"
						bind:checked={confirmed}
						disabled={busy !== null}
					/>
					<span>Shift tutup, antrean semua HP kosong, dan stok sudah dicocokkan.</span>
				</label>
				<button
					type="button"
					class="btn-brand-primary min-h-11 px-4 text-sm"
					disabled={busy !== null || !confirmed}
					onclick={activatePilot}>Siapkan kasir cabang</button
				>
			</div>
		{/if}

		<div class="flex flex-wrap items-center gap-2">
			{#if kioskPilot}
				<button
					type="button"
					class="btn-brand-secondary min-h-11 px-3 text-sm"
					disabled={busy !== null}
					onclick={checkCoordinator}
				>
					Periksa status
				</button>
			{/if}
			<button
				type="button"
				class="btn-brand-secondary min-h-11 px-3 text-sm"
				disabled={busy !== null}
				aria-busy={busy === 'catalog'}
				onclick={prepareCatalog}
			>
				{busy === 'catalog' ? 'Memperbarui…' : 'Perbarui katalog kasir'}
			</button>
			{#if kioskPilot === 'staging'}
				<a
					href="/login?kiosk=staging"
					class="flex min-h-11 items-center text-sm font-semibold text-pink-700 underline"
					>Login uji Balikpapan</a
				>
			{/if}
		</div>
		{#if notice}
			<p
				role="status"
				class="rounded-xl px-3 py-2 {notice.kind === 'error'
					? 'bg-amber-50 text-amber-900'
					: 'bg-emerald-50 text-emerald-800'}"
			>
				{notice.text}
			</p>
		{/if}
	</div>
</details>
