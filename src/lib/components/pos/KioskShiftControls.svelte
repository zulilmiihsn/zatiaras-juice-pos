<script lang="ts">
	import { fetchWithCsrfRetry } from '$lib/utils/csrf';
	import { parseApiError } from '$lib/utils/errorHandling';
	import { goto } from '$app/navigation';
	import { logoutSession } from '$lib/services/sessionService';
	import { readPendingKioskPayment } from '$lib/services/kioskPosPayment';
	import type { KioskPosSession } from '$lib/services/kioskPosSession';

	let { session, hasCart }: { session: KioskPosSession; hasCart: boolean } = $props();
	let busy = $state(false);
	let message = $state('');
	let openId: string | undefined;
	const openShift = $derived(session.shiftStatus.state === 'open' ? session.shiftStatus : null);

	async function updateShift(event: SubmitEvent & { currentTarget: HTMLFormElement }) {
		event.preventDefault();
		if (busy) return;
		busy = true;
		message = '';
		try {
			if (!navigator.onLine) throw new Error('Sambungkan internet untuk mengubah status toko.');
			if (hasCart || readPendingKioskPayment(session))
				throw new Error('Selesaikan keranjang dan pembayaran terlebih dahulu.');
			const form = new FormData(event.currentTarget);
			const response = await fetchWithCsrfRetry('/api/pos/kiosk', {
				method: 'PATCH',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					action: openShift ? 'close' : 'open',
					id: openShift?.id ?? (openId ??= crypto.randomUUID()),
					openingCash: Number(form.get('openingCash')),
					confirm: form.get('confirm') === 'yes',
					pin: form.get('pin'),
					expectedBranch: session.branch,
					expectedUserId: session.userId
				}),
				signal: AbortSignal.timeout(12000)
			});
			if (response.ok) window.location.reload();
			else message = await parseApiError(response, 'Status toko belum terkonfirmasi.');
		} catch (error) {
			message =
				error instanceof Error && !(error instanceof TypeError) && error.name === 'Error'
					? error.message
					: 'Status toko belum terkonfirmasi. Ulangi dengan data yang sama.';
		} finally {
			busy = false;
		}
	}

	async function logout() {
		if (busy) return;
		busy = true;
		try {
			if (!(await logoutSession())) throw new Error();
			await goto('/login');
		} catch {
			// Keep the current screen when the server has not confirmed logout.
			message = 'Keluar belum terkonfirmasi. Coba lagi.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2 text-sm">
	<details>
		<summary class="cursor-pointer font-semibold">
			{openShift
				? 'Toko buka'
				: session.shiftStatus.state === 'closed'
					? 'Toko tutup'
					: 'Status toko belum siap'}
		</summary>
		{#if openShift || session.shiftStatus.state === 'closed'}
			<form class="my-3 grid gap-2" onsubmit={updateShift}>
				{#if openShift}
					<label class="flex items-center gap-2">
						<input type="checkbox" name="confirm" value="yes" required />
						Konfirmasi tutup shift
					</label>
				{:else}
					<label class="grid gap-1">
						Modal awal (Rp)
						<input
							class="rounded-lg border p-2"
							name="openingCash"
							inputmode="numeric"
							pattern="[0-9]+"
							required
						/>
					</label>
				{/if}
				{#if session.pinRequired}
					<label class="grid gap-1">
						PIN toko
						<input
							class="rounded-lg border p-2"
							type="password"
							name="pin"
							inputmode="numeric"
							pattern={'[0-9]{4}'}
							maxlength="4"
							autocomplete="off"
							required
						/>
					</label>
				{/if}
				<button class="btn-brand-primary" type="submit" disabled={busy}
					>{openShift ? 'Tutup Toko' : 'Buka Toko'}</button
				>
			</form>
		{/if}
		<a href="/pos" data-sveltekit-reload class="underline">Periksa status toko</a>
	</details>
	<div class="flex gap-4">
		<a class="font-semibold underline" href="/pos/bayar">Periksa pembayaran</a>
		<button class="font-semibold underline" disabled={busy} onclick={logout} type="button"
			>Keluar</button
		>
	</div>
	{#if message}<p role="status" class="w-full">{message}</p>{/if}
</div>
