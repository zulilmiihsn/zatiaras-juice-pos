<script lang="ts">
	import ModalSheet from '$lib/components/shared/ModalSheet.svelte';
	import { formatRupiah } from '$lib/utils/currency';
	import { PAYMENT } from '$lib/constants/ui';
	import type { createBayarState } from '$lib/stores/bayarState.svelte';

	type BayarState = ReturnType<typeof createBayarState>;

	let { s }: { s: BayarState } = $props();

	const cashTemplates = PAYMENT.QUICK_AMOUNTS;
	const keypad = [
		[1, 2, 3],
		[4, 5, 6],
		[7, 8, 9],
		['⌫', 0, 'C']
	];
</script>

{#if s.showCashModal}
	<ModalSheet open={s.showCashModal} title="Pembayaran Tunai" onClose={s.closeCashModal}>
		<fieldset disabled={s.isProcessingPayment} class="pb-6 md:min-h-[60dvh] md:pb-8">
			<div class="mb-4 text-center text-xs font-semibold text-slate-500 md:mb-6 md:text-sm">
				Masukkan jumlah uang diterima dari pelanggan
			</div>
			<input
				type="text"
				aria-label="Jumlah uang diterima"
				inputmode="numeric"
				pattern="[0-9]*"
				class="mb-3.5 w-full rounded-2xl border-2 border-pink-200/90 bg-pink-50/40 px-4 py-3 text-center text-2xl font-black text-slate-900 transition-all outline-none focus:border-pink-500 focus:bg-white focus:ring-4 focus:ring-pink-500/15 md:mb-5 md:py-4 md:text-3xl"
				value={s.formattedCashReceived}
				oninput={(e) => {
					const target = e.target as HTMLInputElement;
					const raw = target.value.replace(/\D/g, '');
					s.cashReceived = raw;
				}}
				placeholder="0"
			/>
			<div class="mb-4 flex flex-wrap justify-center gap-2 md:mb-6 md:gap-3">
				<button
					type="button"
					class="min-h-[44px] cursor-pointer rounded-full border border-pink-500 bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 px-4 py-2 text-xs font-extrabold text-white shadow-md shadow-pink-500/20 transition-all hover:brightness-105 active:scale-95 md:px-6 md:text-sm"
					onclick={() => s.handleSetExactCash()}
				>
					Uang Pas (Rp {formatRupiah(s.totalHarga)})
				</button>
				{#each cashTemplates as t (t)}
					<button
						type="button"
						class="min-h-[44px] cursor-pointer rounded-full border border-pink-200/80 bg-pink-50/70 px-4 py-2 text-xs font-extrabold text-pink-600 shadow-2xs transition-all hover:border-pink-300 hover:bg-pink-100 active:scale-95 md:px-6 md:text-sm"
						onclick={() => s.handleAddCashTemplate(t)}
					>
						+ Rp {formatRupiah(t)}
					</button>
				{/each}
			</div>
			<div class="mx-auto grid w-full grid-cols-3 gap-2.5 md:gap-4">
				{#each keypad as row, rowIdx (rowIdx)}
					{#each row as key (key)}
						<button
							type="button"
							class="flex min-h-[50px] w-full cursor-pointer items-center justify-center rounded-2xl bg-slate-100/90 py-3 text-lg font-bold text-slate-800 shadow-2xs transition-all hover:bg-slate-200 active:scale-95 md:py-6 md:text-2xl {key ===
							'⌫'
								? 'col-span-1 text-pink-600'
								: ''} {key === 'C' ? 'text-rose-500' : ''}"
							onclick={() => s.handleKeypadButton(key)}>{key}</button
						>
					{/each}
				{/each}
			</div>
		</fieldset>
		{#snippet footer()}
			<div class="flex flex-col gap-2.5">
				<div
					class="mb-1 flex items-center justify-between px-2 text-xs font-bold text-slate-700 sm:text-sm"
				>
					<span>Kembalian:</span>
					<span
						class="text-base font-extrabold {s.kembalian < 0
							? 'text-rose-500'
							: 'text-emerald-600'}">Rp {s.kembalian >= 0 ? formatRupiah(s.kembalian) : '0'}</span
					>
				</div>
				{#if s.paymentTakingLong}
					<p role="status" class="text-center text-sm text-slate-600">
						Transaksi masih diproses. Jangan tutup halaman atau buat transaksi baru.
					</p>
				{/if}
				<button
					type="button"
					class="min-h-[48px] w-full cursor-pointer rounded-full bg-gradient-to-r from-pink-600 via-pink-500 to-rose-500 py-3.5 text-sm font-extrabold text-white shadow-lg shadow-pink-500/25 transition-all hover:brightness-105 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
					onclick={s.finishCash}
					disabled={s.isProcessingPayment || s.kembalian < 0 || !s.cashReceived}
				>
					{s.isProcessingPayment ? 'Memproses…' : 'Selesai'}
				</button>
			</div>
		{/snippet}
	</ModalSheet>
{/if}
