<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import ArrowLeft from '@lucide/svelte/icons/arrow-left';
	import PageHeader from '$lib/components/shared/PageHeader.svelte';
	import HeaderBackButton from '$lib/components/shared/HeaderBackButton.svelte';
	import CashierMaintenance from '$lib/components/pengaturan/CashierMaintenance.svelte';
	import { userRole } from '$lib/stores/userRole.svelte';
	import { isOwnerRole } from '$lib/utils/roles';
	import type { PageProps } from './$types';

	let { data }: PageProps = $props();

	onMount(() => {
		if (!isOwnerRole(userRole.value)) {
			goto('/unauthorized');
		}
	});
</script>

<div class="page-content bg-canvas flex min-h-dvh flex-col pb-20">
	<PageHeader variant="compact">
		<div class="mx-auto flex w-full max-w-5xl items-center justify-between">
			<HeaderBackButton href="/pengaturan/pemilik" label="Kembali ke Pengaturan Pemilik">
				<ArrowLeft class="h-5 w-5 stroke-[2.2]" />
			</HeaderBackButton>
			<h1 class="text-lg font-bold tracking-tight text-white drop-shadow-xs">
				Status dan Sinkron Kasir
			</h1>
			<div class="h-10 w-10"></div>
		</div>
	</PageHeader>

	<div class="relative z-20 mx-auto -mt-6 flex w-full max-w-5xl flex-1 flex-col gap-4 px-4 md:px-6">
		{#key data.kioskBranch}
			<CashierMaintenance kioskPilot={data.kioskPilot} kioskBranch={data.kioskBranch} />
		{/key}
	</div>
</div>
