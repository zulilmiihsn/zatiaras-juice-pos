<script lang="ts">
	import { onMount } from 'svelte';
	import RefreshCw from '@lucide/svelte/icons/refresh-cw';
	import Smartphone from '@lucide/svelte/icons/smartphone';
	import ShieldCheck from '@lucide/svelte/icons/shield-check';
	import BookOpen from '@lucide/svelte/icons/book-open';
	import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
	import ExternalLink from '@lucide/svelte/icons/external-link';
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
	const badgeClass = $derived(
		status?.paused
			? 'bg-amber-100 text-amber-800'
			: status?.shift === 'open'
				? 'bg-emerald-100 text-emerald-700'
				: status?.shift === 'uninitialized'
					? 'bg-amber-100 text-amber-800'
					: 'bg-slate-100 text-slate-600'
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
			notice = { kind: 'error', text: 'Status belum bisa dimuat. Cek koneksi lalu coba lagi.' };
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
				notice = {
					kind: 'success',
					text: 'Kasir cabang sudah aktif. Kasir bisa langsung pakai seperti biasa.'
				};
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
				? { kind: 'success', text: 'Daftar menu kasir sudah diperbarui.' }
				: { kind: 'error', text: 'Gagal memperbarui menu. Cek koneksi lalu coba lagi.' };
		} catch {
			notice = {
				kind: 'error',
				text: 'Gagal memperbarui menu. Cek koneksi lalu coba lagi.'
			};
		} finally {
			busy = null;
		}
	}
</script>

<div class="flex flex-col gap-4">
	<!-- 1. Kartu Utama: Status Koordinator & Sinkron Katalog -->
	<section class="soft-float-card flex flex-col gap-4 p-5 md:p-6">
		<div class="flex items-start justify-between gap-3">
			<div class="flex items-start gap-3">
				<div class="icon-badge-pink">
					<Smartphone class="h-5 w-5 stroke-[2.2] md:h-6 md:w-6" aria-hidden="true" />
				</div>
				<div class="min-w-0">
					<div class="flex flex-wrap items-center gap-2">
						<h2 class="text-sm font-black text-slate-900 md:text-base">Kasir Cabang</h2>
						<span
							class="rounded-full bg-pink-100/80 px-2.5 py-0.5 text-[10px] font-black text-pink-700"
						>
							Cabang {branchLabel}
						</span>
						{#if kioskPilot}
							<span class="rounded-full px-2.5 py-0.5 text-[10px] font-black {badgeClass}">
								{busy === 'status' && !status
									? 'Memeriksa…'
									: status?.paused
										? 'Dijeda'
										: shiftLabel}
							</span>
						{/if}
					</div>
					<p class="mt-1 text-xs leading-relaxed text-slate-500 md:text-sm">
						{kioskPilot
							? 'Cek kondisi toko dan kirim pembaruan menu ke HP kasir.'
							: 'Kirim daftar menu dan harga terbaru ke HP kasir.'}
					</p>
				</div>
			</div>
		</div>

		{#if kioskPilot}
			<div class="space-y-3" aria-live="polite" aria-busy={busy === 'status'}>
				{#if busy === 'status' && !status}
					<div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div class="h-[76px] animate-pulse rounded-2xl bg-slate-100"></div>
						<div class="h-[76px] animate-pulse rounded-2xl bg-pink-50/70"></div>
					</div>
				{:else}
					<dl class="grid grid-cols-1 gap-3 sm:grid-cols-2">
						<div class="rounded-2xl border border-slate-100 bg-slate-50/80 px-4 py-3.5">
							<dt class="text-xs font-bold tracking-wider text-slate-500 uppercase">Status toko</dt>
							<dd class="mt-1 text-lg font-black tracking-tight text-slate-900">{shiftLabel}</dd>
						</div>
						<div class="rounded-2xl border border-pink-100/80 bg-pink-50/40 px-4 py-3.5">
							<dt class="text-xs font-bold tracking-wider text-pink-700/80 uppercase">
								Menunggu sinkron
							</dt>
							<dd
								class="mt-1 text-lg font-black tracking-tight {(status?.pending ?? 0) > 0
									? 'text-pink-600'
									: 'text-slate-900'}"
							>
								{status?.pending ?? '—'}
							</dd>
						</div>
					</dl>
				{/if}

				{#if status?.paused}
					<div
						class="flex items-center gap-2.5 rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-xs font-bold text-amber-900"
					>
						<TriangleAlert class="size-4 shrink-0 text-amber-700" aria-hidden="true" />
						<span>Kasir sedang dijeda.</span>
					</div>
				{/if}

				<p class="text-xs leading-relaxed text-slate-500">
					Belum termasuk transaksi yang masih tersimpan di HP kasir.
				</p>
			</div>
		{/if}

		<div class="flex flex-wrap items-center gap-2.5 border-t border-pink-100/70 pt-4">
			{#if kioskPilot}
				<button
					type="button"
					class="btn-brand-secondary min-h-11 gap-2 px-4 text-sm"
					disabled={busy !== null}
					onclick={checkCoordinator}
				>
					<RefreshCw class="size-4 {busy === 'status' ? 'animate-spin' : ''}" aria-hidden="true" />
					<span>Periksa status</span>
				</button>
			{/if}
			<button
				type="button"
				class="{canActivate
					? 'btn-brand-secondary'
					: 'btn-brand-primary'} min-h-11 gap-2 px-4 text-sm"
				disabled={busy !== null}
				aria-busy={busy === 'catalog'}
				onclick={prepareCatalog}
			>
				<BookOpen class="size-4" aria-hidden="true" />
				<span>{busy === 'catalog' ? 'Memperbarui…' : 'Perbarui katalog kasir'}</span>
			</button>
			{#if kioskPilot === 'staging'}
				<a
					href="/login?kiosk=staging"
					class="btn-brand-ghost inline-flex min-h-11 items-center gap-1.5 px-3 text-sm font-bold text-pink-700"
				>
					<span>Login uji Balikpapan</span>
					<ExternalLink class="size-4" aria-hidden="true" />
				</a>
			{/if}
		</div>

		{#if notice}
			<p
				role="status"
				class="text-xs leading-relaxed font-bold {notice.kind === 'error'
					? 'alert-error-inline'
					: 'rounded-xl border border-emerald-100 bg-emerald-50 px-3.5 py-2.5 text-emerald-700'}"
			>
				{notice.text}
			</p>
		{/if}
	</section>

	<!-- 2. Kartu Aktivasi Cabang (Hanya muncul saat cabang siap diaktifkan) -->
	{#if canActivate}
		<section
			class="soft-float-card flex flex-col gap-4 border-pink-200/80 bg-gradient-to-b from-pink-50/40 to-white p-5 md:p-6"
		>
			<div class="flex items-start gap-3">
				<div class="icon-badge-gradient">
					<ShieldCheck class="h-5 w-5 stroke-[2.2]" aria-hidden="true" />
				</div>
				<div>
					<h2 class="text-sm font-black text-slate-900 md:text-base">Aktifkan Kasir Cabang</h2>
					<p class="mt-1 text-xs leading-relaxed text-slate-500 md:text-sm">
						Pastikan syarat di bawah sudah beres sebelum mulai.
					</p>
				</div>
			</div>

			<label
				class="flex min-h-11 cursor-pointer items-center gap-3 rounded-2xl border border-pink-100 bg-white px-4 py-3 text-xs font-semibold text-slate-700 shadow-2xs md:text-sm"
			>
				<input
					type="checkbox"
					class="size-5 shrink-0 accent-pink-600"
					bind:checked={confirmed}
					disabled={busy !== null}
				/>
				<span>Toko sudah tutup, tidak ada transaksi tertunda di HP, dan stok sudah dicek.</span>
			</label>

			<div>
				<button
					type="button"
					class="btn-brand-primary min-h-11 w-full px-5 text-sm sm:w-auto"
					disabled={busy !== null || !confirmed}
					onclick={activatePilot}
				>
					Siapkan kasir cabang
				</button>
			</div>
		</section>
	{/if}
</div>
