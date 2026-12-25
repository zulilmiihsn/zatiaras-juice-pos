<script module lang="ts">
	let printingKey = $state<string | null>(null);
</script>

<script lang="ts">
	import Printer from '@lucide/svelte/icons/printer';
	import { printStrukPesananWeb } from '$lib/services/riwayatPrint';
	import { showToast } from '$lib/stores/toastState.svelte';
	import { webOrderIdFromKey } from '$lib/utils/webOrderKey';

	let { orderKey }: { orderKey: string } = $props();

	async function printStruk() {
		if (printingKey) return;
		const key = orderKey;
		printingKey = key;
		try {
			await printStrukPesananWeb(key);
			showToast('Struk dikirim ke printer.', 'success');
		} catch (error) {
			showToast(error instanceof Error ? error.message : 'Gagal mencetak struk.', 'error');
		} finally {
			printingKey = null;
		}
	}
</script>

{#if webOrderIdFromKey(orderKey)}
	<button
		type="button"
		class="flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-pink-200 bg-white px-3 text-sm font-bold text-pink-700 hover:bg-pink-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-pink-600 active:scale-[0.98] disabled:cursor-wait disabled:opacity-60"
		disabled={printingKey !== null}
		onclick={printStruk}
	>
		<Printer class="size-4 shrink-0" aria-hidden="true" />
		{printingKey === orderKey ? 'Menyiapkan struk…' : 'Cetak struk'}
	</button>
{/if}
