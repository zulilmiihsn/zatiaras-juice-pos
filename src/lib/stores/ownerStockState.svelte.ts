// State, perintah, dan lifecycle halaman Pengaturan Pemilik > Stok
// (kebijakan monitoring, notifikasi, rekonsiliasi). Halaman hanya merender.
import { isOwnerRole } from '$lib/utils/roles';
import { goto } from '$app/navigation';
import { browser } from '$app/environment';
import { userRole } from '$lib/stores/userRole.svelte';
import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import {
	isSoundEnabled,
	setSoundEnabled,
	isStrictStockEnforcement,
	setStrictStockEnforcement,
	playLowStockSound,
	requestNotificationPermission
} from '$lib/services/stockAlertService';
import { fetchStockPolicy, updateStockPolicy } from '$lib/services/stockPolicyService';
import { createStockReconciliation } from '$lib/stores/stockReconciliation.svelte';
import { formatQueuedAt } from '$lib/stores/stockReconciliationRequest';

export function createOwnerStockState() {
	const reconciliation = createStockReconciliation(loadPolicy);

	let soundEnabled = $state(true);
	let strictStockEnabled = $state(false);
	let notifPermission = $state<NotificationPermission>('default');

	// Master toggle monitoring stok per cabang (sumber kebenaran: server).
	let policyMode = $state<'tracked' | 'ignored'>('tracked');
	let policyRevision = $state(0);
	let policyCanManage = $state(false);
	let policyLoading = $state(true);
	let policyError = $state('');
	let policyToggling = $state(false);
	let showDisableConfirm = $state(false);
	let showEnableConfirm = $state(false);

	let enableError = $state('');

	async function confirmEnableStock() {
		enableError = '';
		if (!reconciliation.reconJob) {
			await reconciliation.startReconciliation();
			if (!reconciliation.reconJob) {
				// startReconciliation gagal: reconError sudah diisi, biarkan modal
				// konfirmasi tetap terbuka agar pemilik bisa baca lalu batalkan.
				enableError = reconciliation.reconError;
				return;
			}
		}
		showEnableConfirm = false;
		reconciliation.showReconModal = true;
	}

	function toggleSound() {
		soundEnabled = !soundEnabled;
		setSoundEnabled(soundEnabled);
		if (soundEnabled) {
			playLowStockSound(true);
		}
	}

	function toggleStrictStock() {
		strictStockEnabled = !strictStockEnabled;
		setStrictStockEnforcement(strictStockEnabled);
	}

	async function handleRequestNotif() {
		const res = await requestNotificationPermission();
		notifPermission = res;
		playLowStockSound(true);
	}

	async function loadPolicy() {
		policyLoading = true;
		policyError = '';
		try {
			const policy = await fetchStockPolicy();
			policyMode = policy.mode;
			policyRevision = policy.revision;
			policyCanManage = policy.can_manage_policy;
		} catch (error) {
			policyError = error instanceof Error ? error.message : 'Gagal memuat pengaturan stok';
		} finally {
			policyLoading = false;
		}
	}

	async function confirmDisableStock() {
		policyToggling = true;
		policyError = '';
		try {
			const branch = selectedBranch.value;
			const policy = await updateStockPolicy({
				branch,
				expected_revision: policyRevision,
				mode: 'ignored'
			});
			policyMode = policy.mode;
			policyRevision = policy.revision;
			showDisableConfirm = false;
		} catch (error) {
			policyError = error instanceof Error ? error.message : 'Gagal menonaktifkan monitoring stok';
		} finally {
			policyToggling = false;
		}
	}

	function mount(): void {
		if (!isOwnerRole(userRole.value)) {
			goto('/unauthorized');
			return;
		}
		soundEnabled = isSoundEnabled();
		strictStockEnabled = isStrictStockEnforcement();
		if (browser && 'Notification' in window) {
			notifPermission = Notification.permission;
		}
		void loadPolicy();
		void reconciliation.loadPendingReviews();
		void reconciliation.loadActiveReconciliation();
	}

	return {
		get soundEnabled() {
			return soundEnabled;
		},
		get strictStockEnabled() {
			return strictStockEnabled;
		},
		get notifPermission() {
			return notifPermission;
		},
		get policyMode() {
			return policyMode;
		},
		get policyCanManage() {
			return policyCanManage;
		},
		get policyLoading() {
			return policyLoading;
		},
		get policyError() {
			return policyError;
		},
		get policyToggling() {
			return policyToggling;
		},
		get showDisableConfirm() {
			return showDisableConfirm;
		},
		set showDisableConfirm(value) {
			showDisableConfirm = value;
		},
		get showEnableConfirm() {
			return showEnableConfirm;
		},
		set showEnableConfirm(value) {
			showEnableConfirm = value;
		},
		get enableError() {
			return enableError;
		},
		set enableError(value) {
			enableError = value;
		},
		get reconJob() {
			return reconciliation.reconJob;
		},
		get reconLoading() {
			return reconciliation.reconLoading;
		},
		get reconError() {
			return reconciliation.reconError;
		},
		get reconDraft() {
			return reconciliation.reconDraft;
		},
		get reconPendingReviews() {
			return reconciliation.reconPendingReviews;
		},
		get reconSearch() {
			return reconciliation.reconSearch;
		},
		set reconSearch(value) {
			reconciliation.reconSearch = value;
		},
		get showReconModal() {
			return reconciliation.showReconModal;
		},
		set showReconModal(value) {
			reconciliation.showReconModal = value;
		},
		get reconFilter() {
			return reconciliation.reconFilter;
		},
		set reconFilter(value) {
			reconciliation.reconFilter = value;
		},
		get entityMeta() {
			return reconciliation.entityMeta;
		},
		get reconReviews() {
			return reconciliation.reconReviews;
		},
		get reconReviewActing() {
			return reconciliation.reconReviewActing;
		},
		get reconCounted() {
			return reconciliation.reconCounted;
		},
		get reconTotal() {
			return reconciliation.reconTotal;
		},
		get reconComplete() {
			return reconciliation.reconComplete;
		},
		get reconGroups() {
			return reconciliation.reconGroups;
		},
		get reconFilterOptions() {
			return reconciliation.reconFilterOptions;
		},
		confirmEnableStock,
		toggleSound,
		toggleStrictStock,
		handleRequestNotif,
		confirmDisableStock,
		resolveReview: reconciliation.resolveReview,
		formatQueuedAt,
		saveReconCounts: reconciliation.saveReconCounts,
		cancelReconciliation: reconciliation.cancelReconciliation,
		finalizeReconciliation: reconciliation.finalizeReconciliation,
		mount
	};
}

export type OwnerStockState = ReturnType<typeof createOwnerStockState>;
