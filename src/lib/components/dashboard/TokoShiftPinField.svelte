<script lang="ts">
	let {
		requiresCoordinatorPin,
		recoveringPin,
		hasCashierIdentity,
		saving,
		resetConfirmed,
		shiftPin = $bindable(''),
		ownerPassword = $bindable(''),
		newPin = $bindable(''),
		onResetPin,
		onSetPinRecovery
	}: {
		requiresCoordinatorPin: boolean;
		recoveringPin: boolean;
		hasCashierIdentity: boolean;
		saving: boolean;
		resetConfirmed: boolean;
		shiftPin: string;
		ownerPassword: string;
		newPin: string;
		onResetPin: (event: SubmitEvent) => void;
		onSetPinRecovery: (showRecovery: boolean) => void;
	} = $props();
</script>

{#if requiresCoordinatorPin && recoveringPin}
	<form class="mb-4 space-y-2" onsubmit={onResetPin}>
		<label for="shift-reset-password" class="block text-xs font-bold text-slate-700"
			>Password akun pemilik</label
		>
		<input
			id="shift-reset-password"
			class="form-input"
			type="password"
			autocomplete="current-password"
			bind:value={ownerPassword}
			maxlength="256"
			disabled={saving}
			required
		/>
		<label for="shift-reset-new-pin" class="block text-xs font-bold text-slate-700"
			>PIN buka/tutup baru</label
		>
		<input
			id="shift-reset-new-pin"
			class="form-input"
			type="password"
			inputmode="numeric"
			pattern={'[0-9]{4}'}
			maxlength="4"
			autocomplete="off"
			bind:value={newPin}
			disabled={saving}
			required
		/>
		<p class="text-xs text-slate-600">
			Hanya mengganti PIN buka/tutup toko di cabang ini. Shift dan PIN halaman lain tidak berubah.
		</p>
		<div class="flex gap-3">
			<button type="submit" class="btn-brand-primary" disabled={saving}>Reset PIN</button>
			<button type="button" onclick={() => onSetPinRecovery(false)} disabled={saving}>Batal</button>
		</div>
	</form>
{:else if requiresCoordinatorPin}
	<label for="coordinator-shift-pin" class="mb-1.5 block text-xs font-bold text-slate-700"
		>PIN toko</label
	>
	<input
		id="coordinator-shift-pin"
		class="form-input mb-4"
		type="password"
		inputmode="numeric"
		maxlength="4"
		autocomplete="off"
		bind:value={shiftPin}
		disabled={saving}
	/>
	{#if !hasCashierIdentity}
		<button
			type="button"
			class="mb-4 text-sm font-semibold underline"
			onclick={() => onSetPinRecovery(true)}
			disabled={saving}>Lupa PIN?</button
		>
	{/if}
	{#if resetConfirmed}<p role="status" class="mb-4 text-sm">PIN baru siap dipakai.</p>{/if}
{/if}
