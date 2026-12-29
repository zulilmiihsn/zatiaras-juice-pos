import { selectedBranch } from '$lib/stores/selectedBranch.svelte';
import { showToast } from '$lib/stores/toastState.svelte';
import { fetchWithCsrfRetry } from '$lib/utils/csrf';
import { getApiErrorMessage, reportApiFailure } from '$lib/utils/errorHandling';

/** Form ganti kredensial pemilik dan kasir. */
export function createSecurityCredentials() {
	let pemilikChangeMode = $state<'all' | 'username' | 'password'>('all');
	let kasirChangeMode = $state<'all' | 'username' | 'password'>('all');

	// ─── State Kredensial Pemilik ──────────────────────────────────────────
	let oldUsername = $state('pemilik');
	let newUsername = $state('');
	let oldPassword = $state('');
	let newPassword = $state('');
	let confirmPassword = $state('');
	let userPassError = $state('');
	let isSavingPemilik = $state(false);

	// Visibility toggles Pemilik
	let showOldPassword = $state(false);
	let showNewPassword = $state(false);
	let showConfirmPassword = $state(false);

	// ─── State Kredensial Kasir ────────────────────────────────────────────
	let kasirOldUsername = $state('kasir');
	let kasirNewUsername = $state('');
	let kasirOldPassword = $state('');
	let kasirNewPassword = $state('');
	let kasirConfirmPassword = $state('');
	let kasirUserPassError = $state('');
	let isSavingKasir = $state(false);

	// Visibility toggles Kasir
	let showKasirOldPassword = $state(false);
	let showKasirNewPassword = $state(false);
	let showKasirConfirmPassword = $state(false);

	async function handleChangeUserPass(e: Event) {
		e.preventDefault();
		userPassError = '';

		if (!oldUsername.trim()) {
			oldUsername = 'pemilik';
		}
		if (!oldPassword.trim()) {
			userPassError = 'Password saat ini wajib diisi untuk verifikasi.';
			return;
		}

		const wantsUsername = pemilikChangeMode === 'all' || pemilikChangeMode === 'username';
		const wantsPassword = pemilikChangeMode === 'all' || pemilikChangeMode === 'password';

		if (wantsUsername && !newUsername.trim()) {
			userPassError = 'Username baru wajib diisi.';
			return;
		}
		if (wantsUsername && oldUsername.trim() === newUsername.trim()) {
			userPassError = 'Username baru tidak boleh sama dengan username saat ini.';
			return;
		}

		if (wantsPassword) {
			if (!newPassword.trim() || !confirmPassword.trim()) {
				userPassError = 'Password baru dan konfirmasi password wajib diisi.';
				return;
			}
			if (newPassword !== confirmPassword) {
				userPassError = 'Konfirmasi password baru tidak cocok.';
				return;
			}
		}

		isSavingPemilik = true;
		try {
			const branch = selectedBranch.value;
			const res = await fetchWithCsrfRetry('/api/gantikeamanan', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					usernameLama: oldUsername.trim(),
					usernameBaru: wantsUsername ? newUsername.trim() : undefined,
					passwordLama: oldPassword,
					passwordBaru: wantsPassword ? newPassword : undefined,
					branch,
					targetRole: 'pemilik'
				})
			});
			const data = await res.json();
			if (!res.ok || !data.success) {
				reportApiFailure(data, res.status, '/api/gantikeamanan');
				userPassError = getApiErrorMessage(data, res.status, 'Gagal update kredensial pemilik.');
				return;
			}
			userPassError = '';
			showToast(data.message || 'Kredensial Pemilik berhasil diperbarui!', 'success');
			if (wantsUsername) {
				oldUsername = newUsername.trim();
				newUsername = '';
			}
			oldPassword = '';
			newPassword = '';
			confirmPassword = '';
		} catch {
			userPassError = 'Terjadi error pada server.';
		} finally {
			isSavingPemilik = false;
		}
	}

	async function handleChangeUserPassKasir(e: Event) {
		e.preventDefault();
		kasirUserPassError = '';

		if (!kasirOldUsername.trim()) {
			kasirOldUsername = 'kasir';
		}
		if (!kasirOldPassword.trim()) {
			kasirUserPassError = 'Password kasir saat ini wajib diisi untuk verifikasi.';
			return;
		}

		const wantsUsername = kasirChangeMode === 'all' || kasirChangeMode === 'username';
		const wantsPassword = kasirChangeMode === 'all' || kasirChangeMode === 'password';

		if (wantsUsername && !kasirNewUsername.trim()) {
			kasirUserPassError = 'Username baru kasir wajib diisi.';
			return;
		}
		if (wantsUsername && kasirOldUsername.trim() === kasirNewUsername.trim()) {
			kasirUserPassError = 'Username baru tidak boleh sama dengan username saat ini.';
			return;
		}

		if (wantsPassword) {
			if (!kasirNewPassword.trim() || !kasirConfirmPassword.trim()) {
				kasirUserPassError = 'Password baru dan konfirmasi password wajib diisi.';
				return;
			}
			if (kasirNewPassword !== kasirConfirmPassword) {
				kasirUserPassError = 'Konfirmasi password baru tidak cocok.';
				return;
			}
		}

		isSavingKasir = true;
		try {
			const branch = selectedBranch.value;
			const res = await fetchWithCsrfRetry('/api/gantikeamanan', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					usernameLama: kasirOldUsername.trim(),
					usernameBaru: wantsUsername ? kasirNewUsername.trim() : undefined,
					passwordLama: kasirOldPassword,
					passwordBaru: wantsPassword ? kasirNewPassword : undefined,
					branch,
					targetRole: 'kasir'
				})
			});
			const data = await res.json();
			if (!res.ok || !data.success) {
				reportApiFailure(data, res.status, '/api/gantikeamanan');
				kasirUserPassError = getApiErrorMessage(data, res.status, 'Gagal update kredensial kasir.');
				return;
			}
			kasirUserPassError = '';
			showToast(data.message || 'Kredensial Kasir berhasil diperbarui!', 'success');
			if (wantsUsername) {
				kasirOldUsername = kasirNewUsername.trim();
				kasirNewUsername = '';
			}
			kasirOldPassword = '';
			kasirNewPassword = '';
			kasirConfirmPassword = '';
		} catch {
			kasirUserPassError = 'Terjadi error pada server.';
		} finally {
			isSavingKasir = false;
		}
	}

	return {
		get pemilikChangeMode() {
			return pemilikChangeMode;
		},
		set pemilikChangeMode(value) {
			pemilikChangeMode = value;
		},
		get kasirChangeMode() {
			return kasirChangeMode;
		},
		set kasirChangeMode(value) {
			kasirChangeMode = value;
		},
		get oldUsername() {
			return oldUsername;
		},
		set oldUsername(value) {
			oldUsername = value;
		},
		get newUsername() {
			return newUsername;
		},
		set newUsername(value) {
			newUsername = value;
		},
		get oldPassword() {
			return oldPassword;
		},
		set oldPassword(value) {
			oldPassword = value;
		},
		get newPassword() {
			return newPassword;
		},
		set newPassword(value) {
			newPassword = value;
		},
		get confirmPassword() {
			return confirmPassword;
		},
		set confirmPassword(value) {
			confirmPassword = value;
		},
		get userPassError() {
			return userPassError;
		},
		set userPassError(value) {
			userPassError = value;
		},
		get isSavingPemilik() {
			return isSavingPemilik;
		},
		get showOldPassword() {
			return showOldPassword;
		},
		set showOldPassword(value) {
			showOldPassword = value;
		},
		get showNewPassword() {
			return showNewPassword;
		},
		set showNewPassword(value) {
			showNewPassword = value;
		},
		get showConfirmPassword() {
			return showConfirmPassword;
		},
		set showConfirmPassword(value) {
			showConfirmPassword = value;
		},
		get kasirOldUsername() {
			return kasirOldUsername;
		},
		set kasirOldUsername(value) {
			kasirOldUsername = value;
		},
		get kasirNewUsername() {
			return kasirNewUsername;
		},
		set kasirNewUsername(value) {
			kasirNewUsername = value;
		},
		get kasirOldPassword() {
			return kasirOldPassword;
		},
		set kasirOldPassword(value) {
			kasirOldPassword = value;
		},
		get kasirNewPassword() {
			return kasirNewPassword;
		},
		set kasirNewPassword(value) {
			kasirNewPassword = value;
		},
		get kasirConfirmPassword() {
			return kasirConfirmPassword;
		},
		set kasirConfirmPassword(value) {
			kasirConfirmPassword = value;
		},
		get kasirUserPassError() {
			return kasirUserPassError;
		},
		set kasirUserPassError(value) {
			kasirUserPassError = value;
		},
		get isSavingKasir() {
			return isSavingKasir;
		},
		get showKasirOldPassword() {
			return showKasirOldPassword;
		},
		set showKasirOldPassword(value) {
			showKasirOldPassword = value;
		},
		get showKasirNewPassword() {
			return showKasirNewPassword;
		},
		set showKasirNewPassword(value) {
			showKasirNewPassword = value;
		},
		get showKasirConfirmPassword() {
			return showKasirConfirmPassword;
		},
		set showKasirConfirmPassword(value) {
			showKasirConfirmPassword = value;
		},
		handleChangeUserPass,
		handleChangeUserPassKasir
	};
}
