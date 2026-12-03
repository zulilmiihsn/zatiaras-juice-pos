<script lang="ts">
	import type { PageProps } from './$types';
	import { formatRupiah } from '$lib/utils/currency';

	let { data, form }: PageProps = $props();
</script>

<main class="page-content mx-auto max-w-lg p-6">
	<p role="status" class="print:hidden">{form?.message ?? ''}</p>
	{#if form?.receipt}
		<section aria-label="Struk kios" class="my-4 border p-4">
			<h1 class="font-bold">Struk ZatiarasPOS · {data.branch}</h1>
			{#if typeof form.orderNumber === 'number'}<p>Nomor pesanan: {form.orderNumber}</p>{/if}
			<p>ID: {form.receiptId}</p>
			<p>{form.receipt.committed_at}</p>
			<ul>
				{#each form.receipt.items as item}
					<li>{item.jumlah} × {item.nama} · Rp {formatRupiah(item.nominal)}</li>
				{/each}
			</ul>
			<p>Total: Rp {formatRupiah(form.receipt.total_amount)}</p>
			<p>Pembayaran: {form.receipt.metode_bayar === 'tunai' ? 'Tunai' : 'QRIS (dicatat kasir)'}</p>
			{#if form.receipt.metode_bayar === 'tunai' && form.receipt.change !== null}
				<p>Kembalian: Rp {formatRupiah(form.receipt.change)}</p>
			{/if}
			<button type="button" class="btn-brand-primary print:hidden" onclick={() => window.print()}>
				Cetak Struk
			</button>
		</section>
	{/if}
	{#if form && 'retrySameSale' in form && form.retrySameSale}
		<p class="mt-3 print:hidden">
			Muat ulang halaman ini dan, bila browser meminta, konfirmasi kirim ulang formulir yang sama.
			Jangan masukkan ulang pesanan sebagai transaksi baru.
		</p>
	{:else}
		<a href="/pos" class="mt-3 inline-block font-semibold underline print:hidden"
			>Kembali ke Kasir</a
		>
	{/if}
</main>
