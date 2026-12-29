// State, perintah, dan lifecycle halaman Pengaturan Pemilik > Keamanan
// (kredensial pemilik/kasir, PIN, halaman terkunci). Halaman hanya merender.
import { isOwnerRole } from '$lib/utils/roles';
import { goto } from '$app/navigation';
import { userRole, userProfile } from '$lib/stores/userRole.svelte';
import { showToast } from '$lib/stores/toastState.svelte';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { getApiErrorMessage, reportApiFailure } from '$lib/utils/errorHandling';
import { transactionService } from '$lib/services/transactionService';
import { createSecurityCredentials } from '$lib/stores/securityCredentials.svelte';
import { setSecuritySettings } from '$lib/stores/securitySettings.svelte';

export function createSecuritySettingsState() {
	let activeSecurityTab = $state<'pemilik' | 'kasir'>('pemilik');
	const credentials = createSecurityCredentials();

	// ─── State PIN & Proteksi Halaman ──────────────────────────────────────
	let pinActionMode = $state<'change' | 'reset'>('change');
	let oldPin = $state('');
	let pinResetPassword = $state('');
	let newPin = $state('');
	let confirmPin = $state('');
	let lockedPages = $state<string[]>([]);
	// Daftar terakhir yang dikonfirmasi server (berbeda dari toggle yang belum disimpan).
	let savedLockedPages: string[] = [];
	let pinError = $state('');
	let pinConfigured = $state(false);
	let pengaturanKeamananId = $state('');
	let isSavingPin = $state(false);
	let isSavingPages = $state(false);

	// PIN visibility toggles
	let showOldPin = $state(false);
	let showPinResetPassword = $state(false);
	let showNewPin = $state(false);
	let showConfirmPin = $state(false);

	function setPinActionMode(mode: 'change' | 'reset') {
		pinActionMode = mode;
		pinError = '';
		oldPin = '';
		pinResetPassword = '';
		showOldPin = false;
		showPinResetPassword = false;
	}

	async function mount(): Promise<void> {
		if (!isOwnerRole(userRole.value)) {
			goto('/unauthorized');
			return;
		}

		if (userProfile.value && typeof userProfile.value === 'object') {
			const p = userProfile.value as { username?: string };
			if (p.username) {
				credentials.oldUsername = p.username;
			}
		}

		let data: { pinConfigured?: boolean; halaman_terkunci?: string[]; id?: string } | null;
		try {
			data = (await transactionService.getOne('pengaturan')) as typeof data;
		} catch (error) {
			// Jangan tampilkan default (PIN "belum diatur") seolah data server.
			console.error('[gantikeamanan] muat pengaturan gagal:', error);
			showToast('Pengaturan keamanan gagal dimuat. Muat ulang halaman sebelum mengubah.', 'error');
			return;
		}
		if (data) {
			pinConfigured = data.pinConfigured === true;
			lockedPages = data.halaman_terkunci || [];
			savedLockedPages = lockedPages;
			pengaturanKeamananId = data.id ?? '';
			setSecuritySettings({
				lockedPages: pinConfigured ? lockedPages : [],
				pinConfigured
			});
		}
	}

	async function savePinSettings(event: Event) {
		event.preventDefault();
		pinError = '';
		const isResetMode = pinConfigured && pinActionMode === 'reset';
		const trimmedOldPin = oldPin.trim();
		const trimmedNewPin = newPin.trim();
		const trimmedConfirmPin = confirmPin.trim();

		if (isResetMode) {
			if (!pinResetPassword.trim() || !trimmedNewPin || !trimmedConfirmPin) {
				pinError = 'Password pemilik dan PIN baru wajib diisi.';
				return;
			}
		} else if ((pinConfigured && !trimmedOldPin) || !trimmedNewPin || !trimmedConfirmPin) {
			pinError = 'Semua field wajib diisi.';
			return;
		}
		if (trimmedNewPin !== trimmedConfirmPin) {
			pinError = 'Konfirmasi PIN tidak cocok.';
			return;
		}
		if (trimmedNewPin.length !== 4 || !/^[0-9]+$/.test(trimmedNewPin)) {
			pinError = 'PIN harus 4 digit angka.';
			return;
		}
		if (['0000', '1111', '1234', '4321'].includes(trimmedNewPin)) {
			pinError = 'PIN terlalu mudah ditebak (hindari 1234, 0000, 1111, 4321).';
			return;
		}

		isSavingPin = true;
		try {
			const response = await fetchWithCsrfRetry('/api/pin', {
				method: isResetMode ? 'POST' : 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(
					isResetMode
						? { ownerPassword: pinResetPassword, newPin: trimmedNewPin }
						: { currentPin: trimmedOldPin, newPin: trimmedNewPin }
				)
			});
			const payload = await response.json().catch(() => null);
			if (!response.ok || payload?.ok !== true) {
				reportApiFailure(payload, response.status, '/api/pin');
				pinError = getApiErrorMessage(
					payload,
					response.status,
					isResetMode ? 'Gagal membuat PIN baru.' : 'Gagal menyimpan PIN.'
				);
				return;
			}
			showToast(
				isResetMode ? 'PIN baru berhasil dibuat!' : 'PIN Keamanan berhasil disimpan!',
				'success'
			);
			oldPin = '';
			pinResetPassword = '';
			newPin = '';
			confirmPin = '';
			pinError = '';
			showOldPin = false;
			showPinResetPassword = false;
			showNewPin = false;
			showConfirmPin = false;
			pinActionMode = 'change';
			pinConfigured = true;
			// Hanya daftar yang sudah tersimpan di server; toggle belum disimpan tidak berlaku.
			setSecuritySettings({
				lockedPages: savedLockedPages,
				pinConfigured: true
			});
		} catch (error) {
			console.error('[gantikeamanan] update PIN gagal:', error);
			pinError = 'Gagal menyimpan perubahan. Coba lagi.';
		} finally {
			isSavingPin = false;
		}
	}

	function togglePageLock(pageKey: string) {
		if (lockedPages.includes(pageKey)) {
			lockedPages = lockedPages.filter((p) => p !== pageKey);
		} else {
			lockedPages = [...lockedPages, pageKey];
		}
	}

	async function saveLockedPages() {
		if (!pengaturanKeamananId) {
			showToast('Pengaturan keamanan belum termuat. Muat ulang halaman lalu coba lagi.', 'error');
			return;
		}
		isSavingPages = true;
		try {
			await transactionService.updateRows(
				'pengaturan',
				{ halaman_terkunci: lockedPages },
				{ id: pengaturanKeamananId }
			);
			savedLockedPages = lockedPages;
			setSecuritySettings({
				lockedPages: pinConfigured ? lockedPages : [],
				pinConfigured
			});
			showToast(
				pinConfigured
					? 'Pengaturan halaman terkunci berhasil disimpan!'
					: 'Pengaturan halaman disimpan. Proteksi aktif setelah PIN diatur.',
				'success'
			);
		} catch (error) {
			showToast(
				'Gagal menyimpan pengaturan: ' + (error instanceof Error ? error.message : String(error)),
				'error'
			);
		} finally {
			isSavingPages = false;
		}
	}

	return {
		get activeSecurityTab() {
			return activeSecurityTab;
		},
		set activeSecurityTab(value) {
			activeSecurityTab = value;
		},
		get pemilikChangeMode() {
			return credentials.pemilikChangeMode;
		},
		set pemilikChangeMode(value) {
			credentials.pemilikChangeMode = value;
		},
		get kasirChangeMode() {
			return credentials.kasirChangeMode;
		},
		set kasirChangeMode(value) {
			credentials.kasirChangeMode = value;
		},
		get oldUsername() {
			return credentials.oldUsername;
		},
		set oldUsername(value) {
			credentials.oldUsername = value;
		},
		get newUsername() {
			return credentials.newUsername;
		},
		set newUsername(value) {
			credentials.newUsername = value;
		},
		get oldPassword() {
			return credentials.oldPassword;
		},
		set oldPassword(value) {
			credentials.oldPassword = value;
		},
		get newPassword() {
			return credentials.newPassword;
		},
		set newPassword(value) {
			credentials.newPassword = value;
		},
		get confirmPassword() {
			return credentials.confirmPassword;
		},
		set confirmPassword(value) {
			credentials.confirmPassword = value;
		},
		get userPassError() {
			return credentials.userPassError;
		},
		set userPassError(value) {
			credentials.userPassError = value;
		},
		get isSavingPemilik() {
			return credentials.isSavingPemilik;
		},
		get showOldPassword() {
			return credentials.showOldPassword;
		},
		set showOldPassword(value) {
			credentials.showOldPassword = value;
		},
		get showNewPassword() {
			return credentials.showNewPassword;
		},
		set showNewPassword(value) {
			credentials.showNewPassword = value;
		},
		get showConfirmPassword() {
			return credentials.showConfirmPassword;
		},
		set showConfirmPassword(value) {
			credentials.showConfirmPassword = value;
		},
		get kasirOldUsername() {
			return credentials.kasirOldUsername;
		},
		set kasirOldUsername(value) {
			credentials.kasirOldUsername = value;
		},
		get kasirNewUsername() {
			return credentials.kasirNewUsername;
		},
		set kasirNewUsername(value) {
			credentials.kasirNewUsername = value;
		},
		get kasirOldPassword() {
			return credentials.kasirOldPassword;
		},
		set kasirOldPassword(value) {
			credentials.kasirOldPassword = value;
		},
		get kasirNewPassword() {
			return credentials.kasirNewPassword;
		},
		set kasirNewPassword(value) {
			credentials.kasirNewPassword = value;
		},
		get kasirConfirmPassword() {
			return credentials.kasirConfirmPassword;
		},
		set kasirConfirmPassword(value) {
			credentials.kasirConfirmPassword = value;
		},
		get kasirUserPassError() {
			return credentials.kasirUserPassError;
		},
		set kasirUserPassError(value) {
			credentials.kasirUserPassError = value;
		},
		get isSavingKasir() {
			return credentials.isSavingKasir;
		},
		get showKasirOldPassword() {
			return credentials.showKasirOldPassword;
		},
		set showKasirOldPassword(value) {
			credentials.showKasirOldPassword = value;
		},
		get showKasirNewPassword() {
			return credentials.showKasirNewPassword;
		},
		set showKasirNewPassword(value) {
			credentials.showKasirNewPassword = value;
		},
		get showKasirConfirmPassword() {
			return credentials.showKasirConfirmPassword;
		},
		set showKasirConfirmPassword(value) {
			credentials.showKasirConfirmPassword = value;
		},
		get pinActionMode() {
			return pinActionMode;
		},
		setPinActionMode,
		get oldPin() {
			return oldPin;
		},
		set oldPin(value) {
			oldPin = value;
		},
		get pinResetPassword() {
			return pinResetPassword;
		},
		set pinResetPassword(value) {
			pinResetPassword = value;
		},
		get newPin() {
			return newPin;
		},
		set newPin(value) {
			newPin = value;
		},
		get confirmPin() {
			return confirmPin;
		},
		set confirmPin(value) {
			confirmPin = value;
		},
		get lockedPages() {
			return lockedPages;
		},
		get pinError() {
			return pinError;
		},
		get pinConfigured() {
			return pinConfigured;
		},
		get isSavingPin() {
			return isSavingPin;
		},
		get isSavingPages() {
			return isSavingPages;
		},
		get showOldPin() {
			return showOldPin;
		},
		set showOldPin(value) {
			showOldPin = value;
		},
		get showPinResetPassword() {
			return showPinResetPassword;
		},
		set showPinResetPassword(value) {
			showPinResetPassword = value;
		},
		get showNewPin() {
			return showNewPin;
		},
		set showNewPin(value) {
			showNewPin = value;
		},
		get showConfirmPin() {
			return showConfirmPin;
		},
		set showConfirmPin(value) {
			showConfirmPin = value;
		},
		handleChangeUserPass: credentials.handleChangeUserPass,
		handleChangeUserPassKasir: credentials.handleChangeUserPassKasir,
		savePinSettings,
		togglePageLock,
		saveLockedPages,
		mount
	};
}

export type SecuritySettingsState = ReturnType<typeof createSecuritySettingsState>;
