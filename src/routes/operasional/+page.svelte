<script lang="ts">
	import type { PageProps } from './$types';
	import KioskCashier from '$lib/components/pos/KioskCashier.svelte';

	let { data, form }: PageProps = $props();
</script>

<KioskCashier {data} {form} />
