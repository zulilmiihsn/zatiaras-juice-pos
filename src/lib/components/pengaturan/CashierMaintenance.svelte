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

<details class="soft-float-card group px-5 md:px-6" ontoggle={onToggle}>
	<summary
		class="flex min-h-11 cursor-pointer list-none items-center justify-between gap-3 rounded-lg text-sm font-bold text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600 [&::-webkit-details-marker]:hidden"
	>
		Status dan sinkron kasir
		<ChevronDown
			class="h-4 w-4 shrink-0 text-slate-500 transition-transform duration-200 ease-out group-open:rotate-180 motion-reduce:transition-none"
			aria-hidden="true"
		/>
	</summary>
	<div class="space-y-3 border-t border-pink-100/80 py-3.5">
		<p class="text-xs text-slate-500 md:text-sm">Cabang {branchLabel}</p>
		{#if kioskPilot}
			<div class="space-y-2" aria-live="polite" aria-busy={busy === 'status'}>
				{#if busy === 'status'}
					<p class="text-sm text-slate-500">Memeriksa status…</p>
				{:else}
					<dl class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm">
						<dt class="text-slate-500">Status toko</dt>
						<dd class="font-semibold text-slate-700">{shiftLabel}</dd>
						<dt class="text-slate-500">Menunggu sinkron</dt>
						<dd class="font-semibold text-slate-700">{status?.pending ?? '—'}</dd>
					</dl>
				{/if}
				{#if status?.paused}<p class="text-xs font-semibold text-amber-700">
						Kasir sedang dijeda.
					</p>{/if}
				<p class="text-xs leading-relaxed text-slate-500">
					Antrean di server. Data yang masih tersimpan di HP kasir tidak dihitung.
				</p>
			</div>
		{/if}

		{#if canActivate}
			<div class="space-y-2 border-t border-pink-100/80 pt-3.5">
				<label class="flex min-h-11 items-center gap-3 text-sm text-slate-700">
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
				class="text-xs leading-relaxed font-semibold {notice.kind === 'error'
					? 'rounded-xl border border-rose-100 bg-rose-50 p-3 text-rose-700'
					: 'text-emerald-700'}"
			>
				{notice.text}
			</p>
		{/if}
	</div>
</details>
